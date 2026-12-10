// Every environment variable the API reads, checked once at startup. A missing or malformed one stops the process with
// its name, instead of failing on the first request that needs it. README's table lists them all.

export type Config = {
  /** The port the API listens on, on 127.0.0.1; its tunnel publishes it. */
  port: number;
};

export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];

  const port = Number(env.PORT ?? "3340");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PORT must be a port number, not "${env.PORT}"`);

  if (problems.length > 0) throw new Error(`Configuration: ${problems.join("; ")}`);
  return { port };
}
