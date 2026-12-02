// PM2 config for maimai-update (SvelteKit + adapter-node).
// deploy.sh keeps APP_DIR/current pointed at the active release,
// while APP_DIR/data persists the SQLite database across releases.

const appName = process.env.APP_NAME || 'maimai-update';
const appDir = process.env.APP_DIR || '/home/polariss/maimai-update';
const port = Number(process.env.PORT || 3001);

module.exports = {
  apps: [
    {
      name: appName,
      script: 'build/index.js',
      cwd: `${appDir}/current`,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: port,
        DB_PATH: `${appDir}/data/maimai.db`,
        NODE_OPTIONS: '--max-old-space-size=256',
      },
      max_memory_restart: '384M',
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
      error_file: `${appDir}/logs/error.log`,
      out_file: `${appDir}/logs/out.log`,
      kill_timeout: 5000,
    },
  ],
};
