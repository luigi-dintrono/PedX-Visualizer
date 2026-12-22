// Connection settings shared by the app and every script.
//
// Certificates are verified unless DB_SSL_INSECURE=1. An sslmode in the URL overrides
// the `ssl` option of pg, so the decision has to be written into the URL as well.
// pg treats require as verify-full and prints a warning for it; naming verify-full
// keeps that behaviour in pg 9, where require will stop verifying.
function databaseConfig(env = process.env) {
  const insecure = env.DB_SSL_INSECURE === '1';
  return {
    connectionString: env.DATABASE_URL?.replace(/([?&]sslmode=)(?:prefer|require|verify-ca|verify-full)(?=[&#]|$)/,
      `$1${insecure ? 'no-verify' : 'verify-full'}`),
    ssl: env.NODE_ENV === 'production' ? { rejectUnauthorized: !insecure } : false,
  };
}
module.exports = { databaseConfig };
