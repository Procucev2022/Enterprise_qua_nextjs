jest.mock('../src/middleware/auth', () => ({
  authenticate: jest.fn(),
  requireRole: jest.fn((...roles) => Object.assign(jest.fn(), { allowedRoles: roles })),
}));

const { authenticate } = require('../src/middleware/auth');
const router = require('../src/routes/audit');

function routeFor(path, method) {
  return router.stack
    .map((layer) => layer.route)
    .find((route) => route && route.path === path && route.methods[method]);
}

describe('audit route access policy', () => {
  test('restricts trail reads and verification to admins', () => {
    const readRoute = routeFor('/', 'get');
    const verifyRoute = routeFor('/verify', 'get');

    expect(readRoute.stack.some((layer) => layer.handle === authenticate)).toBe(true);
    expect(readRoute.stack.find((layer) => layer.handle.allowedRoles)?.handle.allowedRoles).toEqual(['admin']);
    expect(verifyRoute.stack.find((layer) => layer.handle.allowedRoles)?.handle.allowedRoles).toEqual(['admin']);
  });

  test('exposes zero HTTP mutation or delete routes on immutable audit trail', () => {
    expect(routeFor('/', 'post')).toBeUndefined();
    expect(routeFor('/', 'put')).toBeUndefined();
    expect(routeFor('/', 'patch')).toBeUndefined();
    expect(routeFor('/', 'delete')).toBeUndefined();
    expect(routeFor('/:id', 'delete')).toBeUndefined();
  });
});
