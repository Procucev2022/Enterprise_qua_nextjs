import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import SupportChatWidget from '@/app/components/SupportChatWidget';
import * as storeModule from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import { SUPPORT_CHAT_COPY_CONFIRMATION_MS, SUPPORT_CHAT_ENDPOINT } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store');

const strings = UI_STRINGS.supportChat;

// The refusal the support endpoint sends when no support service is connected.
const NOT_CONFIGURED_MESSAGE =
  "I don't have any information regarding this. Please contact our support executive at info@procucev.com.";
const NOT_CONFIGURED_BODY = { success: false, status: 'not_configured', reply: null, error: NOT_CONFIGURED_MESSAGE };
const matchNotConfiguredMessage = (_content: string, element: Element | null) =>
  element?.tagName === 'P' && element?.textContent === NOT_CONFIGURED_MESSAGE;

function jsonResponse(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

function setRole(role: string) {
  (storeModule.useApp as jest.Mock).mockReturnValue({ currentRole: role });
}

function openChat() {
  fireEvent.click(screen.getByLabelText(strings.triggerLabel));
}

function sendText(text: string) {
  const input = screen.getByPlaceholderText(strings.inputPlaceholder);
  fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest('form') as HTMLFormElement);
}

/** The JSON body and headers of every request the widget has sent to the endpoint. */
function sentRequests() {
  return (global.fetch as jest.Mock).mock.calls
    .filter(([url]) => url === SUPPORT_CHAT_ENDPOINT)
    .map(([, init]) => ({ body: JSON.parse(init.body), headers: init.headers }));
}

describe('SupportChatWidget', () => {
  beforeEach(() => {
    setRole('buyer');
    global.fetch = jest.fn().mockResolvedValue(jsonResponse(NOT_CONFIGURED_BODY, 503));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('opens with an empty conversation without any default notice', () => {
    render(<SupportChatWidget />);
    openChat();

    expect(screen.getByText(strings.headerTitle)).toBeInTheDocument();
    expect(screen.queryByText(strings.intro)).not.toBeInTheDocument();
    expect(screen.getByText(strings.roleBuyer)).toBeInTheDocument();

    fireEvent.click(screen.getByTitle(strings.closeTitle));
    expect(screen.queryByText(strings.headerTitle)).not.toBeInTheDocument();
  });

  it('shows the hover prompt only on trigger button hover without blocking side-area pointer events', () => {
    render(<SupportChatWidget />);

    const promptText = screen.getByText(strings.hoverPrompt);
    const promptContainer = promptText.parentElement as HTMLElement;
    const triggerButton = screen.getByLabelText(strings.triggerLabel);
    expect(triggerButton).toHaveClass('peer', 'pointer-events-auto');
    expect(promptContainer).toHaveClass('pointer-events-none', 'peer-hover:opacity-100');
    expect(promptContainer).not.toHaveClass('group-hover:pointer-events-auto');

    fireEvent.click(triggerButton);
    expect(screen.getByText(strings.headerTitle)).toBeInTheDocument();
  });

  it.each([
    ['buyer', strings.roleBuyer],
    ['vendor', strings.roleVendor],
    ['category_manager', strings.roleCategoryManager],
    ['admin', strings.roleAdmin],
  ])('labels the %s workspace', (role, label) => {
    setRole(role);
    render(<SupportChatWidget />);
    openChat();

    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('sends the message to the support endpoint and shows the reply the service returns', async () => {
    (global.fetch as jest.Mock).mockResolvedValue(
      jsonResponse({ success: true, status: 'answered', reply: 'Mode 3 uses the 360° evaluation.' })
    );
    render(<SupportChatWidget />);
    openChat();

    sendText('What is Mode 3?');
    expect(screen.getByText('What is Mode 3?')).toBeInTheDocument();
    expect(await screen.findByText('Mode 3 uses the 360° evaluation.')).toBeInTheDocument();

    expect(global.fetch).toHaveBeenCalledWith(SUPPORT_CHAT_ENDPOINT, expect.objectContaining({ method: 'POST' }));
    expect(sentRequests().map((request) => request.body)).toEqual([{ prompt: 'What is Mode 3?', userRole: 'buyer' }]);
  });

  it('renders bold answer titles, structured lists, clickable links in new tab, and clickable emails', async () => {
    const formattedReply = [
      '**Buyer Subscription Plans**',
      'Procucev offers four buyer plans.',
      '',
      '• **Freemium (FREE):** Unlimited Mode 0.',
      '1. Go to **AI RFQ Create** in the sidebar.',
      'For more details, visit https://qua.procucev.com/buyer/subscription-center or email support@procucev.com.',
    ].join('\n');

    (global.fetch as jest.Mock).mockResolvedValue(
      jsonResponse({ success: true, status: 'answered', reply: formattedReply })
    );
    render(<SupportChatWidget />);
    openChat();

    sendText('What are Buyer Subscription Plans?');

    const title = await screen.findByText('Buyer Subscription Plans');
    expect(title).toHaveClass('font-bold');

    const boldItem = screen.getByText('Freemium (FREE):');
    expect(boldItem.tagName).toBe('STRONG');

    const link = screen.getByRole('link', { name: 'https://qua.procucev.com/buyer/subscription-center' });
    expect(link).toHaveAttribute('href', 'https://qua.procucev.com/buyer/subscription-center');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    const emailLink = screen.getByRole('link', { name: 'support@procucev.com' });
    expect(emailLink).toHaveAttribute('href', 'mailto:support@procucev.com');
  });

  it('shows the not-configured message from the server and invents no reply, ticket or escalation', async () => {
    render(<SupportChatWidget />);
    openChat();

    sendText('Explain vendor subscription plans');
    expect(await screen.findByText(matchNotConfiguredMessage)).toBeInTheDocument();
    expect(screen.queryByText(/Vendor Subscriptions/)).not.toBeInTheDocument();
    expect(screen.queryByText(/TK-\d+/)).not.toBeInTheDocument();
    expect(screen.queryByText(/support@/)).not.toBeInTheDocument();
    expect(screen.queryByText(/will connect with you/i)).not.toBeInTheDocument();
  });

  it('sends the session token and the signed-in role when a session exists', async () => {
    jest.spyOn(authClient, 'getToken').mockReturnValue('session-token');
    setRole('vendor');
    render(<SupportChatWidget />);
    openChat();
    expect(screen.getByText(strings.roleVendor)).toBeInTheDocument();

    sendText('Hello');
    await screen.findByText(matchNotConfiguredMessage);

    const [request] = sentRequests();
    expect(request.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer session-token' });
    expect(request.body).toEqual({ prompt: 'Hello', userRole: 'vendor' });
  });

  it('sends no Authorization header when there is no session', async () => {
    jest.spyOn(authClient, 'getToken').mockReturnValue(null);
    render(<SupportChatWidget />);
    openChat();

    sendText('Hello');
    await screen.findByText(matchNotConfiguredMessage);

    const [request] = sentRequests();
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('shows the connection message and logs the failure when the request cannot be sent', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('offline'));
    render(<SupportChatWidget />);
    openChat();

    sendText('Hi');
    expect(await screen.findByText(strings.unreachable)).toBeInTheDocument();
    expect(logger.buffer).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'ERROR',
        category: 'SUPPORT_CHAT',
        message: 'Support chat request failed',
      }),
    ]));
  });

  it('shows the generic message when the response is not a support answer', async () => {
    (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({ success: false }, 500));
    render(<SupportChatWidget />);
    openChat();

    sendText('Hi');
    expect(await screen.findByText(strings.unexpectedResponse)).toBeInTheDocument();
  });

  it('shows the generic message when the response body is not JSON', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 502,
      json: () => Promise.reject(new SyntaxError('Unexpected token <')),
    });
    render(<SupportChatWidget />);
    openChat();

    sendText('Hi');
    expect(await screen.findByText(strings.unexpectedResponse)).toBeInTheDocument();
  });

  it('ignores an empty submission and sends nothing', () => {
    render(<SupportChatWidget />);
    openChat();

    sendText('   ');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('sends the quick prompt it shows, without any canned answer', async () => {
    render(<SupportChatWidget />);
    openChat();

    fireEvent.click(screen.getByText(strings.quickSourcingModesLabel));
    expect(await screen.findByText(matchNotConfiguredMessage)).toBeInTheDocument();
    expect(screen.getByText(strings.quickSourcingModesPrompt)).toBeInTheDocument();
    expect(sentRequests().map((request) => request.body)).toEqual([
      { prompt: strings.quickSourcingModesPrompt, userRole: 'buyer' },
    ]);
  });

  it('shows buyer-specific quick actions on buyer role and hides vendor RFQ Download button', () => {
    render(<SupportChatWidget />);
    openChat();

    expect(screen.getByText(strings.quickCreateRfqLabel)).toBeInTheDocument();
    expect(screen.getByText(strings.quickBuyerSubscriptionsLabel)).toBeInTheDocument();
    expect(screen.queryByText(strings.quickRfqDownloadLabel)).not.toBeInTheDocument();
  });

  it('shows vendor-specific quick actions on vendor role', () => {
    setRole('vendor');
    render(<SupportChatWidget />);
    openChat();

    expect(screen.getByText(strings.quickRfqDownloadLabel)).toBeInTheDocument();
    expect(screen.queryByText(strings.quickCreateRfqLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.quickSourcingModesLabel)).not.toBeInTheDocument();
  });

  it('disables sending while the service is answering, then re-enables it', async () => {
    let answer: (value: ReturnType<typeof jsonResponse>) => void = () => undefined;
    (global.fetch as jest.Mock).mockImplementation(
      () => new Promise((resolve) => {
        answer = resolve;
      })
    );
    render(<SupportChatWidget />);
    openChat();

    sendText('First question');
    expect(screen.getByRole('status', { name: strings.waitingForReply })).toBeInTheDocument();
    expect(screen.getByTitle(strings.sendTitle)).toBeDisabled();
    expect(screen.getByText(strings.quickBuyerSubscriptionsLabel)).toBeDisabled();

    await act(async () => {
      answer(jsonResponse(NOT_CONFIGURED_BODY, 503));
    });
    expect(await screen.findByText(matchNotConfiguredMessage)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('clears the composer with the clear button without sending anything', () => {
    render(<SupportChatWidget />);
    openChat();

    const input = screen.getByPlaceholderText(strings.inputPlaceholder);
    fireEvent.change(input, { target: { value: 'half typed' } });
    fireEvent.click(screen.getByLabelText(strings.clearInputLabel));

    expect(input).toHaveValue('');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('restart clears the conversation without showing any default notice', async () => {
    render(<SupportChatWidget />);
    openChat();

    sendText('Remember this');
    expect(await screen.findByText(matchNotConfiguredMessage)).toBeInTheDocument();

    fireEvent.click(screen.getByTitle(strings.restartTitle));
    expect(screen.queryByText('Remember this')).not.toBeInTheDocument();
    expect(screen.queryByText(matchNotConfiguredMessage)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.intro)).not.toBeInTheDocument();
  });

  it('maximizes and restores the window', () => {
    render(<SupportChatWidget />);
    openChat();

    fireEvent.click(screen.getByTitle(strings.maximizeTitle));
    fireEvent.click(screen.getByTitle(strings.restoreTitle));
    expect(screen.getByTitle(strings.maximizeTitle)).toBeInTheDocument();
  });

  describe('copying a reply', () => {
    it('confirms the copy and clears the confirmation after the delay', async () => {
      const writeText = jest.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });
      (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({ success: true, reply: 'Copy this reply.' }));
      render(<SupportChatWidget />);
      openChat();
      sendText('Give me a reply');
      expect(await screen.findByText('Copy this reply.')).toBeInTheDocument();

      jest.useFakeTimers();
      try {
        fireEvent.click(screen.getByTitle(strings.copyTitle));
        await act(async () => {
          await Promise.resolve();
        });
        expect(writeText).toHaveBeenCalledWith('Copy this reply.');
        expect(document.querySelector('svg.lucide-check')).not.toBeNull();

        act(() => {
          jest.advanceTimersByTime(SUPPORT_CHAT_COPY_CONFIRMATION_MS);
        });
        expect(document.querySelector('svg.lucide-check')).toBeNull();
      } finally {
        jest.useRealTimers();
      }
    });

    it('logs a failed copy and shows no confirmation', async () => {
      Object.assign(navigator, { clipboard: { writeText: jest.fn().mockRejectedValue(new Error('denied')) } });
      (global.fetch as jest.Mock).mockResolvedValue(jsonResponse({ success: true, reply: 'Copy this reply.' }));
      render(<SupportChatWidget />);
      openChat();
      sendText('Give me a reply');
      expect(await screen.findByText('Copy this reply.')).toBeInTheDocument();

      fireEvent.click(screen.getByTitle(strings.copyTitle));
      await act(async () => {
        await Promise.resolve();
      });

      expect(document.querySelector('svg.lucide-check')).toBeNull();
      expect(logger.buffer).toEqual(expect.arrayContaining([
        expect.objectContaining({
          level: 'WARN',
          category: 'SUPPORT_CHAT',
          message: 'Copying a support chat message failed',
        }),
      ]));
    });
  });
});
