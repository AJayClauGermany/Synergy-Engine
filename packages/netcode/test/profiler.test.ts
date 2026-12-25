import { afterEach, expect, test } from 'bun:test';
import { Profiler, type ProfilerCapture } from '@synergy/engine';
import { TestNetwork } from './harness';

let net: TestNetwork;
afterEach(() => net.dispose());

const sum = ({ frames }: ProfilerCapture, name: string) =>
  frames.reduce((total, { counters }) => total + (counters[name] ?? 0), 0);

test('while the profiler records, what goes over the network is counted on each machine', () => {
  net = new TestNetwork();
  const host = net.host();
  const alice = net.client('alice');
  net.pump();
  for (const machine of [host, alice]) machine.run(() => (Profiler.enabled = true));
  host.unit(1).hp.value = 40;
  net.pump();

  const atHost = host.run(() => Profiler.capture());
  const atAlice = alice.run(() => Profiler.capture());
  expect(sum(atHost, 'messages sent')).toBeGreaterThan(0);
  expect(sum(atHost, 'bytes sent')).toBeGreaterThan(sum(atHost, 'messages sent'));
  expect(sum(atAlice, 'messages received')).toBe(sum(atHost, 'messages sent'));
  expect(sum(atAlice, 'bytes received')).toBe(sum(atHost, 'bytes sent'));
});
