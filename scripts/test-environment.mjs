// Test workers may inherit the running server's SQLite path. Clear it before
// loading application modules. Integration tests can still set a fixture path.
delete process.env.DATABASE_PATH;
process.env.NODE_ENV = 'test';
