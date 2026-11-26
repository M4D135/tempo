import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import os from 'node:os';
import {
  createRelay,
  hostAddresses,
  normalizeIPv4,
  parseArgs,
  parseProbeResponse,
  proxyV1Header,
} from '../../deploy/linux/relais/tempo-relais.mjs';

// Forme minimale d'une adresse d'interface, telle que le relais la lit.
type InterfaceAddress = { address: string; family: string; internal: boolean; netmask?: string };
type Interfaces = Record<string, InterfaceAddress[]>;

// ---------- Aides ----------

// Nettoyage global : chaque test enregistre ses fermetures ici.
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

// Adresse IPv4 non interne de la machine (pour tester le relais depuis une source != cible).
function externalAddress(): string | null {
  const ifaces = os.networkInterfaces();
  const addrs = hostAddresses(ifaces);
  return addrs.length ? addrs[0] : null;
}

const EXTERNAL = externalAddress();

// Requête HTTP complète : écrit le payload, lit tout jusqu'à la fermeture (délai 3 s).
function request(host: string, port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port }, () => {
      sock.write(payload);
    });
    let data = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(new Error('délai request dépassé'));
    }, 3000);
    sock.on('data', (c) => {
      data += c.toString('latin1');
    });
    sock.on('end', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    });
    sock.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(data);
    });
    sock.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

// Échange bidirectionnel : écrit le payload, lit jusqu'à ce que isComplete soit vrai, puis détruit.
function exchange(
  host: string,
  port: number,
  payload: string,
  isComplete: (text: string) => boolean,
): Promise<{ text: string; localPort: number }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port }, () => {
      sock.write(payload);
    });
    let data = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(new Error('délai exchange dépassé'));
    }, 3000);
    sock.on('data', (c) => {
      data += c.toString('latin1');
      if (isComplete(data) && !done) {
        done = true;
        clearTimeout(timer);
        const localPort = sock.localPort ?? 0;
        sock.destroy();
        resolve({ text: data, localPort });
      }
    });
    sock.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

// Faux serveur cible : écoute sur 127.0.0.1:0, mémorise chaque connexion (latin1).
function startTarget(
  reply: (firstChunk: string) => string | null,
): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const received: string[] = [];
    const server = net.createServer((sock) => {
      const idx = received.length;
      received.push('');
      let first = true;
      let answered = false;
      sock.on('data', (chunk) => {
        const s = chunk.toString('latin1');
        received[idx] += s;
        if (first) {
          first = false;
          const r = reply(received[idx]);
          if (r !== null) {
            answered = true;
            sock.end(r);
          }
        }
        // si r === null : écho (pipe sur lui-même)
        if (!answered) sock.write(chunk);
      });
      sock.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const close = () =>
        new Promise<void>((res) => {
          server.close(() => res());
        });
      cleanups.push(close);
      resolve({ port, received, close });
    });
  });
}

// Réponses prédéfinies pour les cibles.
const PROXY_AWARE_REPLY = (first: string): string | null => {
  if (first.startsWith('PROXY TCP4 ') && first.includes('GET /__tempo/relais ')) {
    return 'HTTP/1.1 200 OK\r\nContent-Length: 22\r\nConnection: close\r\n\r\ntempo-relais 192.0.2.1';
  }
  return null;
};

const OLD_REPLY = (first: string): string | null => {
  if (first.startsWith('PROXY ')) {
    return 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n400 Bad Request';
  }
  return null;
};

const SONDE_ATTENDUE =
  'PROXY TCP4 192.0.2.1 192.0.2.2 40000 80\r\nGET /__tempo/relais HTTP/1.1\r\nHost: tempo-relais\r\nConnection: close\r\n\r\n';

// Options communes du relais (ports choisis par le système).
function relayOptions(targetPort: number) {
  return {
    cible: '127.0.0.1',
    ecoute: '0.0.0.0',
    portHttps: 0,
    portHttp: 0,
    cibleHttps: targetPort,
    cibleHttp: targetPort,
    sondeSecondes: 3600,
    log: () => {},
  };
}

// ---------- Tests ----------

describe('parseArgs', () => {
  it('valeurs par défaut avec --cible seule', () => {
    const r = parseArgs(['--cible', '10.0.0.1']);
    expect(r).toEqual({
      cible: '10.0.0.1',
      ecoute: '0.0.0.0',
      portHttps: 443,
      portHttp: 80,
      cibleHttps: 443,
      cibleHttp: 80,
      sondeSecondes: 30,
    });
  });

  it('toutes les options lues', () => {
    const r = parseArgs([
      '--cible',
      '10.0.0.1',
      '--ecoute',
      '127.0.0.1',
      '--port-https',
      '8443',
      '--port-http',
      '8080',
      '--cible-https',
      '9443',
      '--cible-http',
      '9080',
      '--sonde-secondes',
      '60',
    ]);
    expect(r).toEqual({
      cible: '10.0.0.1',
      ecoute: '127.0.0.1',
      portHttps: 8443,
      portHttp: 8080,
      cibleHttps: 9443,
      cibleHttp: 9080,
      sondeSecondes: 60,
    });
  });

  it.each([
    ['sans --cible', [] as string[]],
    ['--cible invalide', ['--cible', 'abc']],
    ['option inconnue', ['--cible', '10.0.0.1', '--inconnu', 'x']],
    ['valeur manquante', ['--cible']],
    ['--port-https hors plage', ['--cible', '10.0.0.1', '--port-https', '70000']],
    ['--cible-http nul', ['--cible', '10.0.0.1', '--cible-http', '0']],
  ])('refuse : %s', (_label, argv) => {
    expect(() => parseArgs(argv)).toThrow(Error);
  });
});

describe('normalizeIPv4', () => {
  it.each([
    ['1.2.3.4', '1.2.3.4'],
    ['::ffff:1.2.3.4', '1.2.3.4'],
    ['::1', null],
    ['2001:db8::1', null],
    ['', null],
    ['1.2.3.256', null],
    [12345, null],
    [null, null],
    [undefined, null],
  ])('normalise %s -> %s', (input, expected) => {
    expect(normalizeIPv4(input as string)).toBe(expected);
  });
});

describe('proxyV1Header', () => {
  it('forme exacte avec une adresse ::ffff:', () => {
    const h = proxyV1Header('::ffff:1.2.3.4', 1234, '::ffff:5.6.7.8', 5678);
    expect(h).toBe('PROXY TCP4 1.2.3.4 5.6.7.8 1234 5678\r\n');
  });

  it('refuse une adresse IPv6', () => {
    expect(() => proxyV1Header('2001:db8::1', 1234, '5.6.7.8', 5678)).toThrow(Error);
  });

  it('refuse le port 0', () => {
    expect(() => proxyV1Header('1.2.3.4', 0, '5.6.7.8', 5678)).toThrow(Error);
  });
});

describe('hostAddresses', () => {
  it('exclut les interfaces virtuelles (lo, docker0, br-abc, veth1, virbr0, vnet3, vboxnet0)', () => {
    const ifaces: Interfaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
      'br-abc': [{ address: '172.18.0.1', family: 'IPv4', internal: false }],
      veth1: [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
      virbr0: [{ address: '192.168.122.1', family: 'IPv4', internal: false }],
      vnet3: [{ address: '10.10.0.1', family: 'IPv4', internal: false }],
      vboxnet0: [{ address: '192.168.56.1', family: 'IPv4', internal: false }],
      eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
    };
    expect(hostAddresses(ifaces)).toEqual(['10.0.0.5']);
  });

  it('exclut 169.254.x.x', () => {
    const ifaces: Interfaces = {
      eth0: [
        { address: '169.254.1.2', family: 'IPv4', internal: false },
        { address: '10.0.0.5', family: 'IPv4', internal: false },
      ],
    };
    expect(hostAddresses(ifaces)).toEqual(['10.0.0.5']);
  });

  it('ignore les IPv6', () => {
    const ifaces: Interfaces = {
      eth0: [
        { address: '2001:db8::1', family: 'IPv6', internal: false },
        { address: '10.0.0.5', family: 'IPv4', internal: false },
      ],
    };
    expect(hostAddresses(ifaces)).toEqual(['10.0.0.5']);
  });

  it('retire les doublons', () => {
    const ifaces: Interfaces = {
      eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
      eth1: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
    };
    expect(hostAddresses(ifaces)).toEqual(['10.0.0.5']);
  });

  it('trie par octets (10.0.0.9 avant 10.0.0.10)', () => {
    const ifaces: Interfaces = {
      eth0: [
        { address: '10.0.0.10', family: 'IPv4', internal: false },
        { address: '10.0.0.9', family: 'IPv4', internal: false },
      ],
    };
    expect(hostAddresses(ifaces)).toEqual(['10.0.0.9', '10.0.0.10']);
  });

  it('plafonne à 16 adresses', () => {
    const addrs: InterfaceAddress[] = [];
    for (let i = 1; i <= 20; i++) {
      addrs.push({ address: `10.0.0.${i}`, family: 'IPv4', internal: false });
    }
    const ifaces: Interfaces = { eth0: addrs };
    const r = hostAddresses(ifaces);
    expect(r.length).toBe(16);
    expect(r[0]).toBe('10.0.0.1');
    expect(r[15]).toBe('10.0.0.16');
  });

  // PC dont la seconde carte, au nom ordinaire, est la passerelle du réseau
  // privé de la machine virtuelle (cas du banc : enp7s0 = 10.77.50.1/24).
  const pcAvecReseauPrive: Interfaces = {
    enp1s0: [{ address: '192.168.250.66', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
    enp7s0: [{ address: '10.77.50.1', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
  };

  it('avec la cible, écarte la carte qui donne sur son réseau, quel que soit son nom', () => {
    expect(hostAddresses(pcAvecReseauPrive, '10.77.50.150')).toEqual(['192.168.250.66']);
  });

  it('sans cible, garde toutes les cartes', () => {
    expect(hostAddresses(pcAvecReseauPrive)).toEqual(['10.77.50.1', '192.168.250.66']);
  });

  it('garde la carte de la cible si elle est la seule', () => {
    const ifaces: Interfaces = { enp7s0: pcAvecReseauPrive.enp7s0 };
    expect(hostAddresses(ifaces, '10.77.50.150')).toEqual(['10.77.50.1']);
  });

  it('sans masque connu, n’écarte rien', () => {
    const ifaces: Interfaces = {
      enp1s0: [{ address: '192.168.250.66', family: 'IPv4', internal: false }],
      enp7s0: [{ address: '10.77.50.1', family: 'IPv4', internal: false }],
    };
    expect(hostAddresses(ifaces, '10.77.50.150')).toEqual(['10.77.50.1', '192.168.250.66']);
  });

  it('une cible d’un autre réseau n’écarte rien', () => {
    expect(hostAddresses(pcAvecReseauPrive, '172.16.4.20')).toEqual(['10.77.50.1', '192.168.250.66']);
  });
});

describe('parseProbeResponse', () => {
  it("détecte 'proxy'", () => {
    const t =
      'HTTP/1.1 200 OK\r\nContent-Length: 22\r\nConnection: close\r\n\r\ntempo-relais 192.0.2.1';
    expect(parseProbeResponse(t)).toBe('proxy');
  });

  it("détecte 'plain' (400)", () => {
    const t = 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n400 Bad Request';
    expect(parseProbeResponse(t)).toBe('plain');
  });

  it("détecte 'plain' (200 sans marque)", () => {
    const t = 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello';
    expect(parseProbeResponse(t)).toBe('plain');
  });

  it("détecte 'unknown' (vide)", () => {
    expect(parseProbeResponse('')).toBe('unknown');
  });
});

describe('sonde', () => {
  it("mode 'proxy' avec cible qui comprend PROXY et sonde exacte reçue", async () => {
    const target = await startTarget(PROXY_AWARE_REPLY);
    const relay = createRelay(relayOptions(target.port));
    cleanups.push(() => relay.stop());
    await relay.start();
    expect(relay.mode()).toBe('proxy');
    expect(target.received[0]).toBe(SONDE_ATTENDUE);
  });

  it("mode 'plain' avec cible ancienne", async () => {
    const target = await startTarget(OLD_REPLY);
    const relay = createRelay(relayOptions(target.port));
    cleanups.push(() => relay.stop());
    await relay.start();
    expect(relay.mode()).toBe('plain');
  });

  it("start() se résout même si cible injoignable, mode 'plain', probe() 'unknown'", async () => {
    // Obtenir un port libre : ouvrir puis fermer un serveur.
    const freePort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        const p = typeof a === 'object' && a ? a.port : 0;
        s.close(() => resolve(p));
      });
    });
    const relay = createRelay(relayOptions(freePort));
    cleanups.push(() => relay.stop());
    await relay.start();
    expect(relay.mode()).toBe('plain');
    expect(await relay.probe()).toBe('unknown');
  });
});

describe('connexion venant de la cible (port HTTP)', () => {
  it('GET /__tempo/relais-hote reçoit 200 + JSON exact', async () => {
    const target = await startTarget(PROXY_AWARE_REPLY);
    const relay = createRelay({
      ...relayOptions(target.port),
      interfaces: () => ({
        eth0: [{ address: '55.54.149.32', family: 'IPv4', internal: false }],
        virbr0: [{ address: '192.168.122.1', family: 'IPv4', internal: false }],
        // Carte sur le réseau de la cible (127.0.0.1) : écartée de la réponse.
        eth1: [{ address: '127.0.0.9', family: 'IPv4', internal: false, netmask: '255.0.0.0' }],
      }),
    });
    cleanups.push(() => relay.stop());
    await relay.start();
    const httpPort = relay.ports().http;
    const resp = await request('127.0.0.1', httpPort, 'GET /__tempo/relais-hote HTTP/1.0\r\n\r\n');
    expect(resp).toContain('200');
    const idx = resp.indexOf('\r\n\r\n');
    const body = resp.slice(idx + 4);
    expect(body).toBe('{"relais":"tempo","version":1,"adresses":["55.54.149.32"]}');
  });

  it('une autre requête reçoit 404', async () => {
    const target = await startTarget(PROXY_AWARE_REPLY);
    const relay = createRelay(relayOptions(target.port));
    cleanups.push(() => relay.stop());
    await relay.start();
    const httpPort = relay.ports().http;
    const resp = await request('127.0.0.1', httpPort, 'GET /autre HTTP/1.0\r\n\r\n');
    expect(resp).toContain('404');
  });
});

describe('relais (depuis une adresse externe)', () => {
  it.skipIf(!EXTERNAL)(
    "mode 'proxy' : cible reçoit PROXY TCP4 + payload, client reçoit l'écho",
    async () => {
      const target = await startTarget(PROXY_AWARE_REPLY);
      const relay = createRelay(relayOptions(target.port));
      cleanups.push(() => relay.stop());
      await relay.start();
      expect(relay.mode()).toBe('proxy');
      const httpPort = relay.ports().http;
      const payload = 'bonjour';
      // La cible renvoie en écho tout ce qu'elle reçoit : l'en-tête, puis le message.
      const { text, localPort } = await exchange(EXTERNAL as string, httpPort, payload, (t) => t.endsWith(payload));
      const expected = `PROXY TCP4 ${EXTERNAL} ${EXTERNAL} ${localPort} ${httpPort}\r\n${payload}`;
      expect(text).toBe(expected);
      // received[0] est la sonde du démarrage ; la connexion relayée vient ensuite.
      expect(target.received[target.received.length - 1]).toBe(expected);
    },
  );

  it.skipIf(!EXTERNAL)(
    "mode 'plain' (cible ancienne) : cible reçoit exactement le payload, sans en-tête",
    async () => {
      const target = await startTarget(OLD_REPLY);
      const relay = createRelay(relayOptions(target.port));
      cleanups.push(() => relay.stop());
      await relay.start();
      expect(relay.mode()).toBe('plain');
      const httpPort = relay.ports().http;
      const payload = 'bonjour';
      const { text } = await exchange(EXTERNAL as string, httpPort, payload, (t) => t.endsWith(payload));
      expect(text).toBe(payload);
      // received[0] est la sonde du démarrage ; la connexion relayée vient ensuite.
      expect(target.received[target.received.length - 1]).toBe(payload);
    },
  );
});

describe('stop()', () => {
  it('refuse une nouvelle connexion après stop et stop() deux fois ne lève rien', async () => {
    const target = await startTarget(PROXY_AWARE_REPLY);
    const relay = createRelay(relayOptions(target.port));
    await relay.start();
    const httpPort = relay.ports().http;
    await relay.stop();
    await expect(request('127.0.0.1', httpPort, 'GET / HTTP/1.0\r\n\r\n')).rejects.toThrow();
    await expect(relay.stop()).resolves.toBeUndefined();
  });
});
