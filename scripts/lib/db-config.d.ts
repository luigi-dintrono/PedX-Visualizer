export function databaseConfig(env?: Record<string, string | undefined>): {
  connectionString: string | undefined; ssl: false | { rejectUnauthorized: boolean };
};
