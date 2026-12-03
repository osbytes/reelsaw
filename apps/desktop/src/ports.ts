import net from "node:net";

function free(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(null));
    srv.listen(port, "127.0.0.1", () => {
      const got = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(got));
    });
  });
}

/**
 * The port used last time when it is still free (APP_URL, and with it sign-in cookies and MCP clients' URLs, stay the
 * same between runs), else one the OS picks.
 */
export async function pickPort(previous: number | undefined): Promise<number> {
  if (previous && (await free(previous))) return previous;
  const port = await free(0);
  if (!port) throw new Error("no free local port");
  return port;
}
