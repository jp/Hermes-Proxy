import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import forge from 'node-forge';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureHermesCa } from '../../electron/src/main/ca';
import { CA_EXTENSIONS, CA_SUBJECT } from '../../electron/src/main/constants';

const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-ca-test-'));
const certPath = path.join(caDir, 'certs', 'ca.pem');
const previousPath = path.join(caDir, 'certs', 'ca.previous.pem');
const keyPath = path.join(caDir, 'keys', 'ca.private.key');

afterAll(() => fs.rmSync(caDir, { recursive: true, force: true }));

const critical = (pem: string, name: string) =>
  Boolean((forge.pki.certificateFromPem(pem).getExtension(name) as { critical?: boolean } | null)?.critical);

const publicKeyOf = (pem: string) => crypto.createPublicKey(pem).export({ type: 'spki', format: 'pem' });

describe('Hermes CA certificate', () => {
  it('marks Basic Constraints and Key Usage critical, as strict clients (Python 3.13+) require', async () => {
    await ensureHermesCa(caDir);
    const pem = fs.readFileSync(certPath, 'utf8');
    expect(critical(pem, 'basicConstraints')).toBe(true);
    expect(critical(pem, 'keyUsage')).toBe(true);
    expect(new crypto.X509Certificate(pem).ca).toBe(true);
    expect(fs.existsSync(previousPath)).toBe(false);
  });

  it('issues the certificate of an earlier version again, with the same key, name and dates', async () => {
    // What earlier versions wrote: the same extensions, none of them critical.
    const keyPem = fs.readFileSync(keyPath, 'utf8');
    const legacy = forge.pki.createCertificate();
    legacy.publicKey = forge.pki.publicKeyFromPem(publicKeyOf(fs.readFileSync(certPath, 'utf8')).toString());
    legacy.serialNumber = '01ab';
    legacy.validity.notBefore = new Date('2025-01-02T03:04:05Z');
    legacy.validity.notAfter = new Date('2035-01-02T03:04:05Z');
    legacy.setSubject(CA_SUBJECT);
    legacy.setIssuer(CA_SUBJECT);
    legacy.setExtensions(CA_EXTENSIONS.map(({ critical: _critical, ...extension }: any) => extension));
    legacy.sign(forge.pki.privateKeyFromPem(keyPem), forge.md.sha256.create());
    const legacyPem = forge.pki.certificateToPem(legacy);
    expect(critical(legacyPem, 'basicConstraints')).toBe(false);
    fs.writeFileSync(certPath, legacyPem);

    await ensureHermesCa(caDir);

    const pem = fs.readFileSync(certPath, 'utf8');
    expect(pem).not.toBe(legacyPem);
    expect(critical(pem, 'basicConstraints')).toBe(true);
    expect(critical(pem, 'keyUsage')).toBe(true);
    expect(fs.readFileSync(previousPath, 'utf8')).toBe(legacyPem);
    expect(fs.readFileSync(keyPath, 'utf8')).toBe(keyPem);

    // Same key and same name: a certificate signed by the CA chains to either of the two.
    const before = new crypto.X509Certificate(legacyPem);
    const after = new crypto.X509Certificate(pem);
    expect(publicKeyOf(pem)).toEqual(publicKeyOf(legacyPem));
    expect(after.subject).toBe(before.subject);
    expect(after.validFrom).toBe(before.validFrom);
    expect(after.validTo).toBe(before.validTo);
    expect(after.serialNumber).not.toBe(before.serialNumber);
    expect(after.verify(crypto.createPublicKey(keyPem))).toBe(true);
  });

  it('leaves an up-to-date certificate alone', async () => {
    const pem = fs.readFileSync(certPath, 'utf8');
    await ensureHermesCa(caDir);
    expect(fs.readFileSync(certPath, 'utf8')).toBe(pem);
  });
});
