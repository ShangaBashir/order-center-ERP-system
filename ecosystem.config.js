module.exports = {
  apps: [
    {
      name: 'order-center-erp',
      script: 'server.js',
      // MUST remain 1 instance so only a single Baileys WhatsApp Linked Device socket connects
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      min_uptime: '10s',
      max_restarts: 50,
      restart_delay: 3000,
      kill_timeout: 5000,
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
        ERP_TIMEZONE: 'Asia/Baghdad'
      }
    }
  ]
};
