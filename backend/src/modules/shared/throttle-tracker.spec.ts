/**
 * @test-kind unit
 * Real:   addressBucket, throttleTracker
 * Faked:  nothing; the input is the three request fields the tracker reads
 * Proves: IPv4 counts per address (also IPv4-mapped, dotted or hex, short or long), IPv6 per /64 in every spelling (compressed, full, upper case,
 *         leading zeros); CF-Connecting-IP counts only from a loopback peer and only when it is an IP; otherwise req.ip
 */
import { addressBucket, throttleTracker } from './throttle-tracker';

describe('addressBucket', () => {
  it.each([
    ['198.51.100.7', '198.51.100.7'],
    ['::ffff:198.51.100.7', '198.51.100.7'],
    ['::ffff:c633:6407', '198.51.100.7'],
    ['::FFFF:C633:6407', '198.51.100.7'],
    ['0:0:0:0:0:ffff:c633:6407', '198.51.100.7'],
    ['0000:0000:0000:0000:0000:ffff:198.51.100.7', '198.51.100.7'],
    ['::ffff:0:1', '0.0.0.1'],
    ['64:ff9b::198.51.100.7', '64:ff9b:0:0::/64'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:ffff:0000:0000:0009', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::', 'fe80:0:0:0::/64'],
  ])('%s counts in %s', (address, bucket) => {
    expect(addressBucket(address)).toBe(bucket);
  });
});

describe('throttleTracker', () => {
  const tunnel = { remoteAddress: '127.0.0.1' };

  it('from the tunnel: CF-Connecting-IP, IPv6 per /64', () => {
    expect(throttleTracker({ ip: '127.0.0.1', socket: tunnel, headers: { 'cf-connecting-ip': '198.51.100.7' } })).toBe('198.51.100.7');
    expect(throttleTracker({ ip: '127.0.0.1', socket: { remoteAddress: '::1' }, headers: { 'cf-connecting-ip': '2001:db8:1:2::5' } })).toBe('2001:db8:1:2::/64');
  });

  it('from another peer, or with a header that is not an IP: req.ip', () => {
    expect(throttleTracker({ ip: '203.0.113.50', socket: { remoteAddress: '203.0.113.50' }, headers: { 'cf-connecting-ip': '198.51.100.7' } })).toBe('203.0.113.50');
    expect(throttleTracker({ ip: '198.51.100.9', socket: tunnel, headers: { 'cf-connecting-ip': 'evil' } })).toBe('198.51.100.9');
    expect(throttleTracker({ ip: '198.51.100.9', socket: tunnel, headers: {} })).toBe('198.51.100.9');
  });
});
