'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const mqtt = require('mqtt');

test('Homey broker supports MQTT 5 and MQTT 3.1.1 over TCP and TLS', { timeout: 15000 }, async t => {
  const flowPublishes = [];
  const devices = Object.assign(new EventEmitter(), {
    connect: async () => {},
    getDevices: async () => ({}),
  });
  const settings = Object.assign(new EventEmitter(), {
    get: key => ({
      users: { tester: { username: 'test-user', password: 'test-password' } },
      publish_homey: true,
      publish_homie: true,
    }[key]),
  });
  const cards = new Map();
  const homey = {
    settings,
    flow: {
      getTriggerCard(id) {
        if (!cards.has(id)) {
          cards.set(id, Object.assign(new EventEmitter(), {
            getArgumentValues: async () => [{ topic: 'test/from-client' }],
            registerRunListener() {},
            trigger: async (...args) => { flowPublishes.push([id, ...args]); },
          }));
        }
        return cards.get(id);
      },
      getActionCard: () => ({ registerRunListener() {} }),
    },
  };
  class App {
    log() {}

    error(error) {
      assert.fail(String(error));
    }
  }
  const load = Module._load;
  let MQTTServerApp;
  try {
    Module._load = function loadWithHomeyMocks(id, ...args) {
      if (id === 'homey') return { App };
      if (id === 'homey-api') return { HomeyAPI: { createAppAPI: async () => ({ devices }) } };
      return load.call(this, id, ...args);
    };
    MQTTServerApp = require('../app');
  } finally {
    Module._load = load;
  }
  const app = new MQTTServerApp();
  app.homey = homey;
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.endAsync(true)));
    if (app.aedes) await new Promise(resolve => app.aedes.close(resolve));
    await Promise.all([app.server, app.serverSecure].filter(Boolean).map(server => (
      new Promise(resolve => server.close(resolve))
    )));
  });
  await app.onInit();

  const ca = fs.readFileSync(path.join(__dirname, '../assets/certificates/public-cert.pem'));
  const connect = (url, options) => {
    const client = mqtt.connect(url, {
      username: 'test-user',
      password: 'test-password',
      reconnectPeriod: 0,
      ...options,
    });
    clients.push(client);
    return client;
  };
  const tcp = `mqtt://127.0.0.1:${app.portMqtt}`;
  const tls = `mqtts://127.0.0.1:${app.portMqtts}`;
  const v5 = connect(tcp, { protocolVersion: 5 });
  const v4 = connect(tls, {
    protocolVersion: 4,
    ca,
    // The app's bundled self-signed certificate has no hostname.
    checkServerIdentity: () => undefined,
  });
  await Promise.all([once(v5, 'connect'), once(v4, 'connect')]);

  const rejected = connect(tcp, { protocolVersion: 5, password: 'bad-password' });
  const [refusal] = await once(rejected, 'error');
  assert.match(refusal.message, /refused/i);

  await v4.subscribeAsync('test/from-client', { qos: 1 });
  const forwarded = once(v4, 'message');
  await v5.publishAsync('test/from-client', 'hello', { qos: 1 });
  const [topic, payload] = await forwarded;
  assert.equal(topic, 'test/from-client');
  assert.equal(payload.toString(), 'hello');
  assert.ok(flowPublishes.some(([id, tokens]) => id === 'any-topic-published' && tokens.value === 'hello'));
  assert.ok(flowPublishes.some(([id, tokens]) => id === 'specific-topic-published' && tokens.topic === topic));

  // Broker-originated publishes retain values but must not trigger inbound flows.
  const priorFlowCount = flowPublishes.length;
  const published = once(app.aedes, 'publish');
  app.publish('test/from-app', 'retained');
  await published;
  const retained = once(v5, 'message');
  await v5.subscribeAsync('test/from-app', { qos: 1 });
  const [retainedTopic, retainedPayload, packet] = await retained;
  assert.equal(retainedTopic, 'test/from-app');
  assert.equal(retainedPayload.toString(), 'retained');
  assert.equal(packet.retain, true);
  assert.equal(flowPublishes.length, priorFlowCount);
});
