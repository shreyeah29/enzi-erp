// Test defaults. Development-only values: never used outside tests.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://enzi:enzi_dev_pw@localhost:5432/enzi_test';
process.env.JWT_SECRET ??= 'dev-test-jwt-secret-0123456789abcdef0123456789';
process.env.DATA_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
process.env.FILE_STORAGE_DIR ??= `${process.cwd()}/.data/test-files`;
process.env.PROCESS_ROLE = 'api';
