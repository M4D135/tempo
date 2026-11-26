#!/usr/bin/env node
// tempo-relais.mjs — relais du PC qui héberge la machine virtuelle de Tempo.
//
// Une machine virtuelle placée sur le réseau privé de son hôte n'est joignable
// que depuis cet hôte. Ce relais écoute les ports web du PC et confie chaque
// connexion, telle quelle, au serveur Tempo de la machine virtuelle : les postes
// du réseau passent par l'adresse du PC. Le chiffrement reste de bout en bout —
// le relais ne voit que des octets, il ne détient ni certificat ni clé.
//
// Deux égards pour le serveur :
//   - l'en-tête PROXY (version 1) lui transmet l'adresse réelle du poste, sans
//     quoi toutes les personnes paraîtraient venir du PC et partageraient la
//     même limite de tentatives de connexion. Il n'est envoyé qu'après que le
//     serveur a prouvé qu'il le comprend (sonde ci-dessous) ;
//   - quand le serveur lui-même le demande, le relais lui donne les adresses du
//     PC, pour qu'il les inscrive dans son certificat.
//
// Node >= 18, sans aucune dépendance. Installé par bin/tempo-relais.sh.

import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// ---------- Analyse des arguments ----------
const DEFAULTS = {
  ecoute: '0.0.0.0',
  portHttps: 443,
  portHttp: 80,
  cibleHttps: 443,
  cibleHttp: 80,
  sondeSecondes: 30,
};

const ALIAS = {
  '--cible': 'cible',
  '--ecoute': 'ecoute',
  '--port-https': 'portHttps',
  '--port-http': 'portHttp',
  '--cible-https': 'cibleHttps',
  '--cible-http': 'cibleHttp',
  '--sonde-secondes': 'sondeSecondes',
};

function parseArgs(argv) {
  const raw = { cible: null, ecoute: null, portHttps: null, portHttp: null, cibleHttps: null, cibleHttp: null, sondeSecondes: null };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = ALIAS[token];
      if (!key) throw new Error(`Option inconnue : ${token}`);
      const val = argv[++i];
      if (val === undefined) throw new Error(`Valeur manquante pour ${token}`);
      raw[key] = val;
    } else {
      throw new Error(`Argument inattendu : ${token}`);
    }
  }
  if (!raw.cible) throw new Error('Option --cible obligatoire');
  const cible = normalizeIPv4(raw.cible);
  if (!cible) throw new Error('Adresse cible IPv4 invalide');
  const ecoute = raw.ecoute ?? DEFAULTS.ecoute;
  if (typeof ecoute !== 'string' || ecoute.trim() === '') throw new Error('Valeur --ecoute invalide');
  const portHttps = parsePort(raw.portHttps ?? DEFAULTS.portHttps, 0, 65535, '--port-https');
  const portHttp = parsePort(raw.portHttp ?? DEFAULTS.portHttp, 0, 65535, '--port-http');
  const cibleHttps = parsePort(raw.cibleHttps ?? DEFAULTS.cibleHttps, 1, 65535, '--cible-https');
  const cibleHttp = parsePort(raw.cibleHttp ?? DEFAULTS.cibleHttp, 1, 65535, '--cible-http');
  const sondeSecondes = parsePort(raw.sondeSecondes ?? DEFAULTS.sondeSecondes, 1, 3600, '--sonde-secondes');
  return { cible, ecoute, portHttps, portHttp, cibleHttps, cibleHttp, sondeSecondes };
}

// Parse un port/entier borné (accepte un nombre ou une chaîne numérique).
function parsePort(value, min, max, name) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} invalide : ${value}`);
  return n;
}

// ---------- Normalisation IPv4 ----------
function normalizeIPv4(address) {
  if (typeof address !== 'string') return null;
  let s = address.trim();
  if (s === '') return null;
  if (s.startsWith('::ffff:') || s.startsWith('::FFFF:')) s = s.slice(7);
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets.join('.');
}

// ---------- En-tête PROXY v1 ----------
function proxyV1Header(clientAddress, clientPort, localAddress, localPort) {
  const c = normalizeIPv4(clientAddress);
  const l = normalizeIPv4(localAddress);
  if (!c) throw new Error('Adresse client non convertible en IPv4');
  if (!l) throw new Error('Adresse locale non convertible en IPv4');
  const cp = checkPort(clientPort);
  const lp = checkPort(localPort);
  return `PROXY TCP4 ${c} ${l} ${cp} ${lp}\r\n`;
}

function checkPort(p) {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`Port invalide : ${p}`);
  return p;
}

// ---------- Adresses hôtes ----------
// Ponts de conteneurs et de virtualisation : aucun poste du réseau n'y arrive.
const EXCLUDED_PREFIXES = ['lo', 'docker', 'br-', 'veth', 'virbr', 'vnet', 'vboxnet', 'vmnet', 'cni', 'flannel', 'lxc', 'podman'];

/**
 * @typedef {{ address: string, family: string | number, internal: boolean, netmask?: string }} InterfaceAddress
 * @typedef {Record<string, InterfaceAddress[] | undefined>} InterfaceMap
 */

function ipv4Number(ip) {
  return ip.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

/** L'adresse et la cible sont-elles sur le même réseau, d'après le masque de la carte ? */
function sameSubnet(address, netmask, target) {
  const mask = netmask ? normalizeIPv4(netmask) : null;
  if (!mask || !target) return false;
  const m = ipv4Number(mask);
  return ((ipv4Number(address) & m) >>> 0) === ((ipv4Number(target) & m) >>> 0);
}

/**
 * Adresses IPv4 de ce PC par lesquelles un poste du réseau peut l'atteindre.
 * Avec la cible (adresse de la machine virtuelle), la carte qui donne sur son
 * réseau privé est écartée aussi, quel que soit son nom : aucun poste n'y
 * arrive. Si elle était la seule, elle est gardée plutôt que de ne rien rendre.
 * @param {InterfaceMap | (() => InterfaceMap)} [interfaces]
 * @param {string | null} [target]
 * @returns {string[]}
 */
function hostAddresses(interfaces, target) {
  const ifaces = typeof interfaces === 'function' ? interfaces() : (interfaces ?? os.networkInterfaces());
  const toward = target ? normalizeIPv4(target) : null;
  const set = new Set();
  const facingTarget = new Set();
  for (const name of Object.keys(ifaces)) {
    const lower = name.toLowerCase();
    if (EXCLUDED_PREFIXES.some((p) => lower.startsWith(p))) continue;
    const list = ifaces[name];
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      const ip = normalizeIPv4(info.address);
      if (!ip) continue;
      if (ip.startsWith('169.254.')) continue;
      (toward && sameSubnet(ip, info.netmask, toward) ? facingTarget : set).add(ip);
    }
  }
  const arr = set.size > 0 ? [...set] : [...facingTarget];
  arr.sort((a, b) => cmpIPv4(a, b));
  return arr.slice(0, 16);
}

function cmpIPv4(a, b) {
  const A = a.split('.').map(Number);
  const B = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    if (A[i] !== B[i]) return A[i] - B[i];
  }
  return 0;
}

// ---------- Analyse de la réponse de sonde ----------
function parseProbeResponse(text) {
  if (typeof text !== 'string' || text === '') return 'unknown';
  const firstLine = text.split('\r\n', 1)[0];
  if (!/^HTTP\/1\.\d \d{3}/.test(firstLine)) return 'unknown';
  const status = Number(firstLine.split(' ')[1]);
  const idx = text.indexOf('\r\n\r\n');
  const body = idx >= 0 ? text.slice(idx + 4) : '';
  if (status === 200) {
    for (const line of body.split('\r\n')) {
      if (line.startsWith('tempo-relais ')) return 'proxy';
    }
  }
  return 'plain';
}

// ---------- Relais ----------
/**
 * @param {{ cible: string, ecoute: string, portHttps: number, portHttp: number, cibleHttps: number,
 *   cibleHttp: number, sondeSecondes: number, log?: (message: string) => void,
 *   interfaces?: () => InterfaceMap }} options
 */
function createRelay(options) {
  const log = typeof options.log === 'function' ? options.log : (m) => process.stderr.write(m + '\n');
  const interfaces = options.interfaces;
  const { cible, ecoute, portHttps, portHttp, cibleHttps, cibleHttp, sondeSecondes } = options;

  let mode = 'plain';
  let timer = null;
  let started = false;
  let stopped = false;
  const sockets = new Set();
  const servers = [];
  let lastTargetErrorLog = 0;

  const actualPorts = { https: portHttps, http: portHttp };

  function isTarget(addr) {
    return normalizeIPv4(addr) === cible;
  }

  // Sonde de capacité PROXY vers la cible (ne rejette jamais).
  async function probe() {
    return new Promise((resolve) => {
      let settled = false;
      let buf = '';
      const sock = net.connect({ host: cible, port: cibleHttp });
      sock.setKeepAlive(true, 60000);
      sock.setNoDelay(true);
      const payload =
        'PROXY TCP4 192.0.2.1 192.0.2.2 40000 80\r\n' +
        'GET /__tempo/relais HTTP/1.1\r\n' +
        'Host: tempo-relais\r\n' +
        'Connection: close\r\n' +
        '\r\n';
      const timeout = setTimeout(() => {
        sock.destroy();
        finish();
      }, 3000);
      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try { sock.destroy(); } catch {}
        const r = parseProbeResponse(buf);
        if (r === 'proxy') setMode('proxy');
        else if (r === 'plain') setMode('plain');
        resolve(r);
      }
      sock.on('connect', () => {
        try { sock.write(payload); } catch { finish(); }
      });
      sock.on('data', (d) => {
        if (buf.length < 4096) buf += d.toString('latin1');
      });
      sock.on('close', finish);
      sock.on('error', () => {
        // Erreur de connexion : mode inchangé, résolution 'unknown'.
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          try { sock.destroy(); } catch {}
          resolve('unknown');
        }
      });
    });
  }

  function setMode(m) {
    if (mode === m) return;
    mode = m;
    log(m === 'proxy'
      ? 'Le serveur Tempo accepte l’en-tête PROXY : l’adresse de chaque poste lui est transmise.'
      : 'Le serveur Tempo ne lit pas l’en-tête PROXY : connexions relayées telles quelles.');
  }

  // Réponse locale sur le port HTTP (requête d'hôte depuis la cible).
  function handleHostProbe(client) {
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; respond404(client); }
    }, 3000);
    client.on('data', (d) => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 4096 || buf.includes('\r\n\r\n')) {
        done = true;
        clearTimeout(timer);
        respondHost(client, buf.toString('latin1'));
      }
    });
    client.on('error', () => { clearTimeout(timer); try { client.destroy(); } catch {} });
    client.on('close', () => clearTimeout(timer));
    client.resume();
  }

  function respondHost(client, text) {
    const firstLine = text.split('\r\n', 1)[0];
    const ok = firstLine === 'GET /__tempo/relais-hote HTTP/1.0' || firstLine === 'GET /__tempo/relais-hote HTTP/1.1';
    if (ok) {
      const body = JSON.stringify({ relais: 'tempo', version: 1, adresses: hostAddresses(interfaces, cible) });
      const head =
        'HTTP/1.1 200 OK\r\n' +
        'Content-Type: application/json\r\n' +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        'Connection: close\r\n' +
        '\r\n';
      try { client.write(head + body); } catch {}
    } else {
      respond404(client);
    }
    try { client.end(); } catch { try { client.destroy(); } catch {} }
  }

  function respond404(client) {
    const head = 'HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
    try { client.write(head); } catch {}
    try { client.end(); } catch { try { client.destroy(); } catch {} }
  }

  // Connexion entrante standard : relais vers la cible.
  function relayConnection(client, targetPort) {
    // Demi-fermeture permise des deux côtés : le relais reste transparent.
    const up = net.connect({ host: cible, port: targetPort, allowHalfOpen: true });
    sockets.add(up);
    let settled = false;
    const ctimeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        logTargetError(`Serveur Tempo injoignable (${cible}:${targetPort}) : délai dépassé`);
        try { up.destroy(); } catch {}
        try { client.destroy(); } catch {}
      }
    }, 10000);
    client.on('error', () => {});
    up.on('error', (err) => {
      settled = true;
      clearTimeout(ctimeout);
      logTargetError(`Serveur Tempo injoignable (${cible}:${targetPort}) : ${err.message}`);
      try { client.destroy(); } catch {}
    });
    up.on('close', () => {
      settled = true;
      clearTimeout(ctimeout);
      sockets.delete(up);
      try { client.destroy(); } catch {}
    });
    client.on('close', () => {
      try { up.destroy(); } catch {}
    });
    up.on('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(ctimeout);
      try {
        up.setKeepAlive(true, 60000);
        up.setNoDelay(true);
        client.setKeepAlive(true, 60000);
        client.setNoDelay(true);
        if (mode === 'proxy') {
          const c = normalizeIPv4(client.remoteAddress);
          const l = normalizeIPv4(client.localAddress);
          if (c && l) {
            up.write(proxyV1Header(client.remoteAddress, client.remotePort, client.localAddress, client.localPort));
          }
        }
        client.pipe(up);
        up.pipe(client);
        client.resume();
      } catch (e) {
        logTargetError(`Erreur relais : ${e.message}`);
        try { up.destroy(); } catch {}
        try { client.destroy(); } catch {}
      }
    });
  }

  function logTargetError(msg) {
    const now = Date.now();
    if (now - lastTargetErrorLog >= 30000) {
      lastTargetErrorLog = now;
      log(msg);
    }
  }

  function makeServer(port, kind) {
    const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: true });
    server.on('connection', (client) => {
      try {
        sockets.add(client);
        client.on('close', () => sockets.delete(client));
        client.on('error', () => {});
        const remote = client.remoteAddress;
        if (kind === 'http' && isTarget(remote)) {
          handleHostProbe(client);
          return;
        }
        if (kind === 'https' && isTarget(remote)) {
          try { client.destroy(); } catch {}
          return;
        }
        relayConnection(client, kind === 'https' ? cibleHttps : cibleHttp);
      } catch (e) {
        log(`Erreur de connexion : ${e.message}`);
        try { client.destroy(); } catch {}
      }
    });
    server.on('error', (err) => {
      log(`Erreur serveur (${kind}) : ${err.message}`);
    });
    return server;
  }

  function listen(server, port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, ecoute);
    });
  }

  async function start() {
    if (started) return;
    started = true;
    const httpsServer = makeServer(portHttps, 'https');
    const httpServer = makeServer(portHttp, 'http');
    servers.push(httpsServer, httpServer);
    try {
      await Promise.all([listen(httpsServer, portHttps), listen(httpServer, portHttp)]);
    } catch (error) {
      // Un port pris : rien ne reste à l'écoute à moitié.
      for (const server of servers) { try { server.close(); } catch {} }
      throw error;
    }
    actualPorts.https = httpsServer.address().port;
    actualPorts.http = httpServer.address().port;
    log(`Relais Tempo : ${ecoute}:${actualPorts.https} -> ${cible}:${cibleHttps} (HTTPS)`);
    log(`Relais Tempo : ${ecoute}:${actualPorts.http} -> ${cible}:${cibleHttp} (HTTP)`);
    await probe();
    timer = setInterval(() => { probe(); }, sondeSecondes * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    return new Promise((resolve) => {
      if (stopped) { resolve(); return; }
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      for (const s of sockets) { try { s.destroy(); } catch {} }
      sockets.clear();
      let pending = servers.length;
      if (pending === 0) { resolve(); return; }
      const done = () => { if (--pending <= 0) resolve(); };
      for (const s of servers) {
        try { s.close(done); } catch { done(); }
      }
    });
  }

  return {
    start,
    stop,
    mode: () => mode,
    ports: () => ({ https: actualPorts.https, http: actualPorts.http }),
    probe,
  };
}

// ---------- Lancement direct ----------
function isDirectRun() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`Erreur : ${e.message}\n`);
    process.exit(2);
  }
  const relay = createRelay(opts);
  relay.start().catch((e) => {
    process.stderr.write(`Erreur de démarrage : ${e.message}\n`);
    process.exit(1);
  });
  const shutdown = () => {
    relay.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

export { parseArgs, normalizeIPv4, proxyV1Header, hostAddresses, parseProbeResponse, createRelay };
