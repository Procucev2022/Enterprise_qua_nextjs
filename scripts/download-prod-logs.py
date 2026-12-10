#!/usr/bin/env python3
"""
Download Cloudflare R2 production logs from bucket `cloudflare-managed-c4b67917`.

Usage examples:
  download-prod-logs                          # Download last 2 days to Enterprise_qua_nextjs/cloudflare-prod-logs
  download-prod-logs --days 5                 # Download last 5 days
  download-prod-logs --dates 2026-12-05 2026-12-08
  download-prod-logs --from 2026-12-01 --to 2026-12-04
  download-prod-logs --list                   # List available date folders in R2
  download-prod-logs --days 3 --out /tmp/logs # Custom output directory
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import gzip
import hashlib
import hmac
import json
import os
import pathlib
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

DEFAULT_ACCOUNT_ID = "0f0b77c43d76a2c5c5282e7e0f80b607"
DEFAULT_BUCKET = "cloudflare-managed-c4b67917"
DEFAULT_OUT_DIR = pathlib.Path(__file__).resolve().parent.parent / "cloudflare-prod-logs"
WRANGLER_CONFIG = pathlib.Path.home() / ".config" / ".wrangler" / "config" / "default.toml"


def normalize_date(value: str) -> dt.date:
    cleaned = value.strip().replace("-", "").replace("/", "")
    if len(cleaned) != 8 or not cleaned.isdigit():
        raise argparse.ArgumentTypeError(
            f"Invalid date '{value}'. Expected YYYY-MM-DD or YYYYMMDD."
        )
    return dt.date(int(cleaned[0:4]), int(cleaned[4:6]), int(cleaned[6:8]))


def read_wrangler_token() -> str:
    env_token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if env_token:
        return env_token.strip()
    if not WRANGLER_CONFIG.exists():
        raise RuntimeError(
            f"Wrangler credentials not found at {WRANGLER_CONFIG}. "
            "Run `wrangler login` or set CLOUDFLARE_API_TOKEN."
        )
    text = WRANGLER_CONFIG.read_text(encoding="utf-8")
    match = re.search(r'oauth_token\s*=\s*"([^"]+)"', text)
    if not match:
        raise RuntimeError(
            f"No oauth_token found in {WRANGLER_CONFIG}. Run `wrangler login`."
        )
    return match.group(1)


def refresh_wrangler_token() -> str:
    """Invoke wrangler whoami to refresh the OAuth token in default.toml."""
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    candidates = [
        repo_root / "frontend" / "node_modules" / ".bin" / "wrangler",
        repo_root / "backend" / "node_modules" / ".bin" / "wrangler",
    ]
    wrangler_bin = next((str(p) for p in candidates if p.exists()), "wrangler")

    env = os.environ.copy()
    nvm_dir = pathlib.Path.home() / ".nvm" / "versions" / "node"
    if nvm_dir.exists():
        versions = sorted(nvm_dir.iterdir(), reverse=True)
        for v in versions:
            bin_dir = v / "bin"
            if (bin_dir / "node").exists():
                env["PATH"] = f"{bin_dir}:{env.get('PATH', '')}"
                break

    subprocess.run(
        [wrangler_bin, "whoami"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=False,
    )
    return read_wrangler_token()


class RateLimiter:
    """Thread-safe pause gate when Cloudflare API returns HTTP 429 or remaining=0."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pause_until = 0.0

    def wait_if_paused(self) -> None:
        while True:
            with self._lock:
                remaining = self._pause_until - time.monotonic()
            if remaining <= 0:
                return
            time.sleep(min(remaining, 1.0))

    def trigger_pause(self, seconds: float, reason: str) -> None:
        with self._lock:
            target = time.monotonic() + seconds
            if target > self._pause_until:
                self._pause_until = target
                print(
                    f"\n[rate-limit] {reason} — pausing {seconds:.0f}s before resuming...",
                    flush=True,
                )


class CloudflareR2ApiClient:
    """Cloudflare REST API v4 client for R2 object listing and download."""

    def __init__(self, account_id: str, bucket: str) -> None:
        self.account_id = account_id
        self.bucket = bucket
        self._token_lock = threading.Lock()
        self._token = read_wrangler_token()
        self._rate_limiter = RateLimiter()
        self._base_url = (
            f"https://api.cloudflare.com/client/v4/accounts/{account_id}"
            f"/r2/buckets/{bucket}/objects"
        )

    def _get_token(self) -> str:
        with self._token_lock:
            return self._token

    def _refresh_token(self, stale_token: str) -> str:
        with self._token_lock:
            if self._token == stale_token:
                self._token = refresh_wrangler_token()
            return self._token

    @staticmethod
    def _parse_ratelimit_reset(headers) -> float | None:
        retry_after = headers.get("Retry-After")
        if retry_after and retry_after.isdigit():
            return float(retry_after)
        rl = headers.get("Ratelimit") or headers.get("ratelimit")
        if rl:
            m_t = re.search(r"t=(\d+)", rl)
            if m_t:
                return float(m_t.group(1))
        return None

    def _request(self, url: str, retries: int = 8) -> bytes:
        for attempt in range(retries):
            self._rate_limiter.wait_if_paused()
            token = self._get_token()
            req = urllib.request.Request(
                url, headers={"Authorization": f"Bearer {token}"}
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    rl = resp.headers.get("Ratelimit") or resp.headers.get("ratelimit")
                    if rl:
                        m_r = re.search(r"r=(\d+)", rl)
                        m_t = re.search(r"t=(\d+)", rl)
                        if m_r and int(m_r.group(1)) <= 2 and m_t:
                            wait_s = max(float(m_t.group(1)), 1.0) + 1.0
                            self._rate_limiter.trigger_pause(
                                wait_s, "Approaching Cloudflare API quota"
                            )
                    return resp.read()
            except urllib.error.HTTPError as err:
                if err.code in (401, 403) and attempt == 0:
                    self._refresh_token(token)
                    continue
                if err.code == 429:
                    wait_s = self._parse_ratelimit_reset(err.headers)
                    if wait_s is None or wait_s <= 0:
                        wait_s = min(60.0, 5.0 * (attempt + 1))
                    else:
                        wait_s += 1.0
                    self._rate_limiter.trigger_pause(
                        wait_s, f"HTTP 429 Too Many Requests"
                    )
                    continue
                if err.code >= 500 and attempt < retries - 1:
                    time.sleep(min(15.0, 1.5 * (attempt + 1)))
                    continue
                body = err.read().decode("utf-8", errors="replace")[:300]
                raise RuntimeError(f"HTTP {err.code} for {url}: {body}") from err
            except (urllib.error.URLError, TimeoutError) as err:
                if attempt < retries - 1:
                    time.sleep(min(15.0, 1.5 * (attempt + 1)))
                    continue
                raise RuntimeError(f"Network error for {url}: {err}") from err
        raise RuntimeError(f"Exceeded retries for {url}")

    def list_date_prefixes(self) -> list[str]:
        url = f"{self._base_url}?{urllib.parse.urlencode({'delimiter': '/', 'per_page': '1000'})}"
        data = json.loads(self._request(url).decode("utf-8"))
        delimited = data.get("result_info", {}).get("delimited", [])
        return [p.rstrip("/") for p in delimited if re.fullmatch(r"\d{8}/", p)]

    def list_objects(self, prefix: str) -> list[dict]:
        objects: list[dict] = []
        cursor: str | None = None
        while True:
            params = {"prefix": prefix, "per_page": "1000"}
            if cursor:
                params["cursor"] = cursor
            url = f"{self._base_url}?{urllib.parse.urlencode(params)}"
            data = json.loads(self._request(url).decode("utf-8"))
            objects.extend(data.get("result", []))
            info = data.get("result_info", {})
            if not info.get("is_truncated"):
                break
            cursor = info.get("cursor")
        return objects

    def get_object(self, key: str) -> bytes:
        quoted = urllib.parse.quote(key, safe="/")
        url = f"{self._base_url}/{quoted}"
        return self._request(url)


class R2S3Client:
    """Optional S3-compatible R2 client (no 1200 req/5min API gateway limit)."""

    def __init__(
        self, account_id: str, bucket: str, access_key: str, secret_key: str
    ) -> None:
        self.host = f"{account_id}.r2.cloudflarestorage.com"
        self.bucket = bucket
        self.access_key = access_key
        self.secret_key = secret_key

    @staticmethod
    def _build_canonical_querystring(
        params: dict[str, str | list[str] | tuple[str, ...]] | list[tuple[str, str]] | None,
    ) -> str:
        """Build an AWS SigV4 canonical query string.

        Parameters are flattened (supporting duplicate/multi-value keys),
        RFC 3986 URI-encoded, and sorted by encoded name then encoded value.
        """
        if not params:
            return ""
        raw_pairs: list[tuple[str, str]] = []
        if isinstance(params, dict):
            for k, v in params.items():
                if isinstance(v, (list, tuple)):
                    for item in v:
                        raw_pairs.append((str(k), str(item)))
                else:
                    raw_pairs.append((str(k), str(v)))
        else:
            for k, v in params:
                raw_pairs.append((str(k), str(v)))

        encoded_pairs = sorted(
            (
                urllib.parse.quote(k, safe="-_.~"),
                urllib.parse.quote(v, safe="-_.~"),
            )
            for k, v in raw_pairs
        )
        return "&".join(f"{ek}={ev}" for ek, ev in encoded_pairs)

    def _signed_get(
        self,
        canonical_uri: str,
        params: dict[str, str | list[str] | tuple[str, ...]] | list[tuple[str, str]] | None = None,
    ) -> bytes:
        now = dt.datetime.now(dt.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        region, service = "auto", "s3"

        canonical_qs = self._build_canonical_querystring(params)
        payload_hash = hashlib.sha256(b"").hexdigest()
        canonical_headers = (
            f"host:{self.host}\n"
            f"x-amz-content-sha256:{payload_hash}\n"
            f"x-amz-date:{amz_date}\n"
        )
        signed_headers = "host;x-amz-content-sha256;x-amz-date"
        canonical_req = (
            f"GET\n{canonical_uri}\n{canonical_qs}\n"
            f"{canonical_headers}\n{signed_headers}\n{payload_hash}"
        )
        scope = f"{date_stamp}/{region}/{service}/aws4_request"
        string_to_sign = (
            f"AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n"
            f"{hashlib.sha256(canonical_req.encode()).hexdigest()}"
        )

        def _sign(key: bytes, msg: str) -> bytes:
            return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()

        k_date = _sign(("AWS4" + self.secret_key).encode("utf-8"), date_stamp)
        k_region = _sign(k_date, region)
        k_service = _sign(k_region, service)
        k_signing = _sign(k_service, "aws4_request")
        signature = hmac.new(
            k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        auth = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )
        url = f"https://{self.host}{canonical_uri}"
        if canonical_qs:
            url += f"?{canonical_qs}"
        req = urllib.request.Request(
            url,
            headers={
                "x-amz-date": amz_date,
                "x-amz-content-sha256": payload_hash,
                "Authorization": auth,
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()

    def list_date_prefixes(self) -> list[str]:
        xml_bytes = self._signed_get(
            f"/{self.bucket}", {"list-type": "2", "delimiter": "/"}
        )
        root = ET.fromstring(xml_bytes)
        ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
        prefixes = [
            el.text.rstrip("/")
            for el in root.findall(".//s3:CommonPrefixes/s3:Prefix", ns)
            if el.text and re.fullmatch(r"\d{8}/", el.text)
        ]
        return prefixes

    def list_objects(self, prefix: str) -> list[dict]:
        objects: list[dict] = []
        token: str | None = None
        ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
        while True:
            params = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
            if token:
                params["continuation-token"] = token
            root = ET.fromstring(self._signed_get(f"/{self.bucket}", params))
            for item in root.findall("s3:Contents", ns):
                key_el = item.find("s3:Key", ns)
                size_el = item.find("s3:Size", ns)
                if key_el is not None and key_el.text:
                    objects.append(
                        {
                            "key": key_el.text,
                            "size": int(size_el.text) if size_el is not None and size_el.text else 0,
                        }
                    )
            trunc = root.find("s3:IsTruncated", ns)
            if trunc is None or trunc.text != "true":
                break
            next_tok = root.find("s3:NextContinuationToken", ns)
            token = next_tok.text if next_tok is not None else None
            if not token:
                break
        return objects

    def get_object(self, key: str) -> bytes:
        quoted = urllib.parse.quote(key, safe="/")
        return self._signed_get(f"/{self.bucket}/{quoted}")


def decode_log_payload(raw: bytes) -> bytes:
    """Decompress gzipped payloads; pass already-decompressed JSON lines through."""
    if raw[:2] == b"\x1f\x8b":
        return gzip.decompress(raw)
    return raw


def target_local_name(key: str) -> str:
    name = key.split("/", 1)[-1]
    if name.endswith(".log.gz"):
        return name[:-7] + ".jsonl"
    if name.endswith(".gz"):
        return name[:-3]
    return name


def resolve_dates(args: argparse.Namespace) -> list[dt.date]:
    if args.dates:
        return sorted(set(args.dates))
    if args.date_from is not None or args.date_to is not None:
        if args.date_from is None or args.date_to is None:
            raise SystemExit("Error: --from and --to must be provided together.")
        if args.date_from > args.date_to:
            raise SystemExit("Error: --from date must be on or before --to date.")
        out: list[dt.date] = []
        cur = args.date_from
        while cur <= args.date_to:
            out.append(cur)
            cur += dt.timedelta(days=1)
        return out
    days = args.days if args.days is not None else 2
    if days < 1:
        raise SystemExit("Error: --days must be at least 1.")
    today_utc = dt.datetime.now(dt.timezone.utc).date()
    return [today_utc - dt.timedelta(days=offset) for offset in range(days - 1, -1, -1)]


def build_client(account_id: str, bucket: str):
    ak = os.environ.get("R2_LOGS_ACCESS_KEY_ID")
    sk = os.environ.get("R2_LOGS_SECRET_ACCESS_KEY")
    if ak and sk:
        print("Using R2 S3-compatible endpoint (R2_LOGS_ACCESS_KEY_ID).", flush=True)
        return R2S3Client(account_id, bucket, ak, sk)
    return CloudflareR2ApiClient(account_id, bucket)


def download_date(
    client,
    date_obj: dt.date,
    out_dir: pathlib.Path,
    workers: int,
    force: bool,
    merge: bool,
) -> tuple[int, int, pathlib.Path | None]:
    prefix = date_obj.strftime("%Y%m%d") + "/"
    date_label = date_obj.strftime("%Y-%m-%d")
    day_dir = out_dir / date_label
    day_dir.mkdir(parents=True, exist_ok=True)

    print(f"\n[{date_label}] Listing objects under {prefix}...", flush=True)
    objects = client.list_objects(prefix)
    objects.sort(key=lambda o: o["key"])
    total = len(objects)
    if total == 0:
        print(f"[{date_label}] No log files found.", flush=True)
        return 0, 0, None

    total_mb = sum(o.get("size", 0) for o in objects) / (1024 * 1024)
    print(
        f"[{date_label}] Found {total} log files ({total_mb:.2f} MB compressed).",
        flush=True,
    )

    to_fetch: list[tuple[str, pathlib.Path]] = []
    skipped = 0
    for obj in objects:
        key = obj["key"]
        dest = day_dir / target_local_name(key)
        if not force and dest.exists() and dest.stat().st_size > 0:
            skipped += 1
        else:
            to_fetch.append((key, dest))

    if skipped:
        print(
            f"[{date_label}] Skipping {skipped} already-downloaded files; fetching {len(to_fetch)}.",
            flush=True,
        )

    downloaded = 0
    failed = 0
    lock = threading.Lock()

    def _fetch_one(item: tuple[str, pathlib.Path]) -> bool:
        key, dest = item
        raw = client.get_object(key)
        payload = decode_log_payload(raw)
        tmp = dest.with_suffix(dest.suffix + ".part")
        tmp.write_bytes(payload)
        tmp.replace(dest)
        return True

    if to_fetch:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(_fetch_one, item): item for item in to_fetch}
            for fut in concurrent.futures.as_completed(futures):
                key, _ = futures[fut]
                try:
                    fut.result()
                    with lock:
                        downloaded += 1
                        if downloaded % 50 == 0 or downloaded == len(to_fetch):
                            print(
                                f"[{date_label}] Downloaded {downloaded}/{len(to_fetch)} "
                                f"(total {downloaded + skipped}/{total})",
                                flush=True,
                            )
                except Exception as exc:
                    with lock:
                        failed += 1
                        print(f"[{date_label}] ERROR {key}: {exc}", file=sys.stderr, flush=True)

    merged_path: pathlib.Path | None = None
    if merge:
        merged_path = out_dir / f"{date_label}.jsonl"
        part_files = sorted(
            p for p in day_dir.iterdir() if p.is_file() and not p.name.endswith(".part")
        )
        with merged_path.open("wb") as out_f:
            for pf in part_files:
                data = pf.read_bytes()
                if data:
                    out_f.write(data)
                    if not data.endswith(b"\n"):
                        out_f.write(b"\n")
        merged_mb = merged_path.stat().st_size / (1024 * 1024)
        print(
            f"[{date_label}] Merged {len(part_files)} files -> {merged_path} ({merged_mb:.2f} MB)",
            flush=True,
        )

    return downloaded + skipped, failed, merged_path


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download Cloudflare R2 production logs for any number of dates."
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--days",
        type=int,
        default=None,
        help="Download logs for the last N UTC days (default: 2).",
    )
    group.add_argument(
        "--dates",
        nargs="+",
        type=normalize_date,
        help="Specific date(s) to download, e.g. --dates 2026-12-08 2026-12-09",
    )
    parser.add_argument(
        "--from",
        dest="date_from",
        type=normalize_date,
        help="Start date (inclusive) for a date range, e.g. 2026-12-01 (requires --to).",
    )
    parser.add_argument(
        "--to",
        dest="date_to",
        type=normalize_date,
        help="End date (inclusive) for a date range, e.g. 2026-12-05 (requires --from).",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="List all available date folders in the R2 bucket and exit.",
    )
    parser.add_argument(
        "--out",
        type=pathlib.Path,
        default=DEFAULT_OUT_DIR,
        help=f"Output directory (default: {DEFAULT_OUT_DIR}).",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=12,
        help="Concurrent download workers (default: 12).",
    )
    parser.add_argument(
        "--no-merge",
        action="store_true",
        help="Do not create a combined <YYYY-MM-DD>.jsonl file per date.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download files even if they already exist locally.",
    )
    parser.add_argument(
        "--account-id",
        default=os.environ.get("R2_LOGS_ACCOUNT_ID", DEFAULT_ACCOUNT_ID),
        help=f"Cloudflare account ID (default: {DEFAULT_ACCOUNT_ID}).",
    )
    parser.add_argument(
        "--bucket",
        default=os.environ.get("R2_LOGS_BUCKET", DEFAULT_BUCKET),
        help=f"R2 bucket name (default: {DEFAULT_BUCKET}).",
    )
    args = parser.parse_args(argv)

    has_from = args.date_from is not None
    has_to = args.date_to is not None
    if has_from != has_to:
        parser.error("--from and --to must be provided together.")
    if (has_from or has_to) and (args.days is not None or args.dates is not None):
        parser.error("--from/--to cannot be combined with --days or --dates.")
    if has_from and has_to and args.date_from > args.date_to:
        parser.error("--from date must be on or before --to date.")
    if args.days is not None and args.days < 1:
        parser.error("--days must be at least 1.")

    return args


def main() -> int:
    args = parse_args()
    client = build_client(args.account_id, args.bucket)

    if args.list:
        prefixes = client.list_date_prefixes()
        print(f"Available dates in R2 bucket '{args.bucket}' ({len(prefixes)} total):")
        for p in prefixes:
            print(f"  {p[0:4]}-{p[4:6]}-{p[6:8]}")
        return 0

    dates = resolve_dates(args)
    out_dir = args.out.expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    print(
        f"Downloading R2 logs from '{args.bucket}' for {len(dates)} date(s): "
        f"{', '.join(d.isoformat() for d in dates)}"
    )
    print(f"Destination: {out_dir}")

    total_ok = 0
    total_failed = 0
    for d in dates:
        ok, fail, _ = download_date(
            client=client,
            date_obj=d,
            out_dir=out_dir,
            workers=max(1, args.workers),
            force=args.force,
            merge=not args.no_merge,
        )
        total_ok += ok
        total_failed += fail

    print(f"\nDone! {total_ok} files ready in {out_dir} ({total_failed} failed).")
    return 1 if total_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
