'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const net = require('node:net');
const path = require('node:path');
const { test } = require('node:test');
const mqtt = require('mqtt');

test('Homey MQTT broker', { timeout: 15000 }, async t => {
  const flows = [];
  const devices = Object.assign(new EventEmitter(), {
    connect: async () => {},
    getDevices: async () => ({}),
    setCapabilityValue: async args => devices.emit('write', args),
  });
  const settings = Object.assign(new EventEmitter(), {
    get: key => ({
      users: { tester: { username: 'test-user', password: 'test-password' } },
      publish_homey: true,
      publish_homie: true,
    }[key]),
  });

  // Stand in for the Homey runtime, but use the app's real TCP and TLS listeners.
  const load = Module._load;
  const mockLoad = t.mock.method(Module, '_load', function(id, ...args) {
    if (id === 'homey') return { App: class {} };
    if (id === 'homey-api') return { HomeyAPI: { createAppAPI: async () => ({ devices }) } };
    return load.call(this, id, ...args);
  });
  const MQTTServerApp = require('../app');
  mockLoad.mock.restore();
  const app = new MQTTServerApp();
  app.log = () => {};
  app.error = error => assert.fail(String(error));
  app.homey = {
    settings,
    flow: {
      getTriggerCard: id => Object.assign(new EventEmitter(), {
        getArgumentValues: async () => [{ topic: 'test/from-client' }],
        registerRunListener() {},
        trigger: async tokens => flows.push({ id, ...tokens }),
      }),
      getActionCard: () => ({ registerRunListener() {} }),
    },
  };

  // Keep the test broker off the LAN and avoid occupying standard MQTT ports.
  const { listen } = net.Server.prototype;
  t.mock.method(net.Server.prototype, 'listen', function(options, callback) {
    return listen.call(this, 0, '127.0.0.1', callback);
  });
  t.after(async () => {
    if (app.aedes) await new Promise(resolve => app.aedes.close(resolve));
    await app.server?.[Symbol.asyncDispose]();
    await app.serverSecure?.[Symbol.asyncDispose]();
  });
  await app.onInit();

  const ca = fs.readFileSync(path.join(__dirname, '../assets/certificates/public-cert.pem'));
  const deviceId = '12345678-1234-1234-1234-123456789abc';
  for (const [protocol, server] of [['mqtt', app.server], ['mqtts', app.serverSecure]]) {
    await t.test(protocol, async subtest => {
      const url = `${protocol}://127.0.0.1:${server.address().port}`;
      const clients = [];
      subtest.after(async () => Promise.all(clients.map(client => client.endAsync(true))));
      for (const protocolVersion of [3, 4, 5]) {
        const options = {
          protocolVersion,
          protocolId: protocolVersion === 3 ? 'MQIsdp' : 'MQTT',
          username: 'test-user',
          password: 'test-password',
          reconnectPeriod: 0,
          ca,
          // The app's bundled self-signed certificate has no hostname.
          checkServerIdentity: () => undefined,
        };
        await assert.rejects(mqtt.connectAsync(url, { ...options, password: 'wrong' }), {
          code: protocolVersion === 5 ? 0x87 : 5,
        });
        clients.push(await mqtt.connectAsync(url, options));
      }
      const [v31, v311, v5] = clients;
      flows.length = 0;

      const topic = 'test/from-client';
      for (const client of clients) await client.subscribeAsync(topic, { qos: 1 });
      const forwarded = once(app.aedes, 'publish');
      const messages = clients.map(client => once(client, 'message'));
      await v5.publishAsync(topic, 'hello', { qos: 1, properties: { contentType: 'text/plain' } });
      for (const [index, [name, payload, packet]] of (await Promise.all(messages)).entries()) {
        assert.equal(name, topic);
        assert.equal(payload.toString(), 'hello');
        assert.equal(packet.qos, 1);
        assert.equal(packet.properties?.contentType, index === 2 ? 'text/plain' : undefined);
      }
      await forwarded;
      assert.deepEqual(flows, [
        { id: 'any-topic-published', topic, value: 'hello' },
        { id: 'specific-topic-published', topic, value: 'hello' },
      ]);

      await v5.subscribeAsync('homey/#');
      await v5.subscribeAsync('homie/#');
      for (const [client, command, value] of [
        [v31, `homey/devices/${deviceId}/capabilities/onoff`, true],
        [v311, `homie/5/${deviceId}/main/onoff/set`, false],
        [v5, `homey/devices/${deviceId}/capabilities/onoff`, false],
      ]) {
        const received = once(v5, 'message');
        const written = once(devices, 'write');
        await client.publishAsync(command, JSON.stringify(value), { qos: 1 });
        const [name, payload] = await received;
        assert.equal(name, command);
        assert.equal(payload.toString(), JSON.stringify(value));
        assert.deepEqual(await written, [{ deviceId, capabilityId: 'onoff', value }]);
      }

      // Broker-originated updates are retained and must not trigger inbound Flows.
      const retainedTopic = `test/${protocol}/from-app`;
      const published = once(app.aedes, 'publish');
      app.publish(retainedTopic, 'retained');
      await published;
      for (const client of clients) {
        const retained = once(client, 'message');
        await client.subscribeAsync(retainedTopic, { qos: 1 });
        const [name, payload, packet] = await retained;
        assert.equal(name, retainedTopic);
        assert.equal(payload.toString(), 'retained');
        assert.equal(packet.retain, true);
      }
      assert.equal(flows.length, 5);
    });
  }
});
