import dns from 'dns/promises';
import http from 'http';
import https from 'https';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { assertSafeWebhookTarget, isBlockedIp, safeRequest } from '../src/lib/webhooks';
import { discover, exchangeCode } from '../src/lib/oidc';

// The address check behind webhook, OIDC and SAML URLs (assertSafeWebhookUrl): what a tenant administrator's URL may
// never reach, including the forms that slipped past a literal-prefix check.
describe('isBlockedIp', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '100.127.255.254',
    '224.0.0.1',
    '198.18.0.1',
    '::1',
    '::',
    '[::1]',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::ffff:10.0.0.1',
    '::7f00:1',
    '::127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::1',
    '2002:7f00:1::',
    '0:0:0:0:0:ffff:7f00:1',
  ])('blocks %s', (ip) => expect(isBlockedIp(ip)).toBe(true));

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '100.63.0.1',
    '100.128.0.1',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
    '::ffff:808:808',
    '64:ff9b::808:808',
    '2001:4860:4860::8888',
  ])('allows %s', (ip) => expect(isBlockedIp(ip)).toBe(false));

  it('is what the URL parser hands over for a mapped literal', () => {
    expect(isBlockedIp(new URL('https://[::ffff:127.0.0.1]/').hostname)).toBe(true);
    expect(isBlockedIp(new URL('https://[::]/').hostname)).toBe(true);
  });
});

describe('assertSafeWebhookTarget & OIDC SSRF guard', () => {
  const originalNodeEnv = config.NODE_ENV;

  afterEach(() => {
    (config as { NODE_ENV: string }).NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  it('blocks hostnames whose DNS resolves to private or metadata IP addresses in production', async () => {
    (config as { NODE_ENV: string }).NODE_ENV = 'production';
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as never);

    await expect(assertSafeWebhookTarget('https://metadata-rebind.example/jwks')).rejects.toThrow(/not allowed/);
  });

  it('refuses a name that does not resolve', async () => {
    (config as { NODE_ENV: string }).NODE_ENV = 'production';
    vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('ENOTFOUND'));
    await expect(assertSafeWebhookTarget('https://flaky.example/hook')).rejects.toThrow(/could not be resolved/);
  });

  it('connects to the address it checked, without asking DNS again', async () => {
    const server = http.createServer((req, res) => res.end(`host ${req.headers.host}`));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    // The name exists only in the mocked answer, so reaching the server proves the checked address was used.
    const res = await safeRequest(`http://pinned.example:${port}/`);
    expect(res.text()).toBe(`host pinned.example:${port}`);
    expect(lookup).toHaveBeenCalledTimes(1);
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('allows hostnames resolving to public IP addresses in production', async () => {
    (config as { NODE_ENV: string }).NODE_ENV = 'production';
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);

    await expect(assertSafeWebhookTarget('https://idp.example.edu/.well-known/openid-configuration')).resolves.toBeUndefined();
  });

  it('blocks OIDC discovery and token exchange against DNS-rebound internal targets before connecting', async () => {
    (config as { NODE_ENV: string }).NODE_ENV = 'production';
    vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
    const requestSpy = vi.spyOn(https, 'request');

    await expect(discover('https://internal-idp.example')).rejects.toThrow(/not allowed/);
    await expect(
      exchangeCode(
        {
          issuer: 'https://internal-idp.example',
          authorization_endpoint: 'https://internal-idp.example/auth',
          token_endpoint: 'https://internal-idp.example/token',
          jwks_uri: 'https://internal-idp.example/jwks',
        },
        { clientId: 'c', clientSecret: 's', redirectUri: 'https://app.example/cb', code: 'code', verifier: 'ver' }
      )
    ).rejects.toThrow(/not allowed/);

    expect(requestSpy).not.toHaveBeenCalled();
  });
});
