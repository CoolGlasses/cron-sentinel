'use strict';
const { loadConfig } = require('./config');
const { Store } = require('./store');
const { PluginClient } = require('./client');
const { buildNotifiers } = require('./notifiers');
const { Scheduler } = require('./scheduler');
const { createServer } = require('./server');

function main() {
  const config = loadConfig();
  const store = new Store(config.storePath);
  const client = new PluginClient();
  const notifiers = buildNotifiers(config);
  const scheduler = new Scheduler({ store, client, notifiers, config, log: (m) => console.error(m) });
  const server = createServer({ store, client, config });

  server.listen(config.port, () => {
    console.log(`cron-sentinel listening on :${config.port} (store: ${config.storePath})`);
  });
  scheduler.start();

  const shutdown = () => { scheduler.stop(); server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main();

module.exports = { main };
