module.exports = {
  apps: [
    {
      name: 'bot-binance-spot',
      script: 'server.js',
      cwd: '/var/www/bot-binance',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '250M',
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        UI_PORT: '3050',
      },
      error_file: '/var/www/bot-binance/pm2-error.log',
      out_file: '/var/www/bot-binance/pm2-out.log',
      merge_logs: true,
      time: true,
    },
  ],
};
