import net from 'net';
import os from 'os';

/** The address clients on this computer are told to use. Not "localhost": that is often ::1 first, where nothing listens. */
export const LOOPBACK = '127.0.0.1';

/**
 * Limits a mockttp server to one address. mockttp takes no address and listens on every interface:
 * its server is created inside start(), stored on the instance and told to listen(port) right away.
 * This catches the server as it is stored and gives that call the address. Check the result with
 * getBoundAddress: a future mockttp could start differently.
 */
export const bindProxyTo = (proxy: object, host: string) => {
  let server: any;
  Object.defineProperty(proxy, 'server', {
    configurable: true,
    enumerable: true,
    get: () => server,
    set: (next) => {
      server = next;
      if (typeof next?.listen !== 'function') return;
      const listen = next.listen.bind(next);
      next.listen = (...args: unknown[]) => (args.length === 1 && typeof args[0] === 'number' ? listen(args[0], host) : listen(...args));
    },
  });
};

/** The address a started mockttp server listens on ("::" or "0.0.0.0" for every interface). */
export const getBoundAddress = (proxy: any): string | null => {
  const address = proxy?.server?.address?.();
  return address && typeof address === 'object' ? address.address : null;
};

/**
 * Whether something on this computer already accepts connections on that port. Binding does not
 * tell: a server on 127.0.0.1 can start on a port that another one holds on every interface (macOS
 * allows it), and then takes its local traffic.
 */
export const isPortInUse = (port: number, hosts = [LOOPBACK, '::1'], timeoutMs = 250) =>
  Promise.all(
    hosts.map(
      (host) =>
        new Promise<boolean>((resolve) => {
          const socket = net.connect({ port, host });
          const done = (inUse: boolean) => {
            socket.destroy();
            resolve(inUse);
          };
          socket.setTimeout(timeoutMs, () => done(false));
          socket.once('connect', () => done(true));
          socket.once('error', () => done(false));
        }),
    ),
  ).then((answers) => answers.some(Boolean));

const isPrivateIpv4 = (ip: string) => {
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  const [first, second] = ip.split('.').map((segment) => Number(segment));
  return first === 172 && second >= 16 && second <= 31;
};

export const getLocalNetworkIp = () => {
  type NetworkEntry = {
    address: string;
    family: string | number;
    internal: boolean;
  };
  const interfaceValues = Object.values(os.networkInterfaces()) as Array<NetworkEntry[] | undefined>;
  const externalIpv4: string[] = [];

  for (const records of interfaceValues) {
    if (!records?.length) continue;
    for (const entry of records) {
      const family = typeof entry.family === 'string' ? entry.family : String(entry.family);
      if (family !== 'IPv4') continue;
      if (entry.internal) continue;
      externalIpv4.push(entry.address);
    }
  }

  if (!externalIpv4.length) return null;
  return externalIpv4.find(isPrivateIpv4) || externalIpv4[0];
};
