import crypto from 'node:crypto';

/**
 * Minimal self-signed ECDSA P-256 certificate, used only when WebTransport is
 * enabled without a CA certificate. Browsers accept it through
 * `serverCertificateHashes`, which requires ECDSA and at most 14 days validity.
 */
export interface SelfSignedCert {
  certPem: string;
  keyPem: string;
  /** SHA-256 of the DER certificate, base64. */
  sha256Base64: string;
  notAfterMs: number;
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  let length: Buffer;
  if (body.length < 0x80) {
    length = Buffer.from([body.length]);
  } else {
    const bytes: number[] = [];
    for (let n = body.length; n > 0; n >>>= 8) bytes.unshift(n & 0xff);
    length = Buffer.from([0x80 | bytes.length, ...bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const OID_ECDSA_SHA256 = Buffer.from('06082a8648ce3d040302', 'hex');
const OID_COMMON_NAME = Buffer.from('0603550403', 'hex');
const OID_SAN = Buffer.from('0603551d11', 'hex');

function utcTime(date: Date): Buffer {
  const text = `${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`;
  return der(0x17, Buffer.from(text, 'ascii'));
}

function altName(host: string): Buffer {
  const octets = host.split('.').map(Number);
  if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return der(0x87, Buffer.from(octets));
  }
  return der(0x82, Buffer.from(host, 'ascii'));
}

export function createSelfSignedCert(hosts: string[], nowMs: number = Date.now()): SelfSignedCert {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const notBefore = new Date(nowMs - 60 * 60 * 1000);
  const notAfter = new Date(nowMs + 13 * 24 * 60 * 60 * 1000);
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const name = sequence(
    der(0x31, sequence(OID_COMMON_NAME, der(0x0c, Buffer.from('starlink-relay')))),
  );
  const algorithm = sequence(OID_ECDSA_SHA256);
  const names = [...new Set(hosts)].map(altName);
  const extensions = der(
    0xa3,
    sequence(sequence(OID_SAN, der(0x04, sequence(...names)))),
  );
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    sequence(utcTime(notBefore), utcTime(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), signature));
  const base64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n').trimEnd();
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    sha256Base64: crypto.createHash('sha256').update(certDer).digest('base64'),
    notAfterMs: notAfter.getTime(),
  };
}
