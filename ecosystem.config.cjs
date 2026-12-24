const path = require('path');
const os = require('os');
const root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const dataDir = path.join(root, 'components/model-provider');

module.exports = {
  apps: [{
    name: 'zylos-model-provider',
    script: 'src/index.js',
    cwd: __dirname,
    env: {
      NODE_ENV: 'production',
      ZYLOS_DIR: root
    },
    // Restart on failure
    autorestart: true,
    stop_exit_codes: [0],
    max_restarts: 10,
    restart_delay: 5000,
    // Logs managed by PM2
    error_file: path.join(dataDir, 'logs/error.log'),
    out_file: path.join(dataDir, 'logs/out.log'),
    log_date_format: 'YYYY-MM-DD HH:mm:ss'
  }]
};
