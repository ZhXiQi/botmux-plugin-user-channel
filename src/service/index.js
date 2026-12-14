const PORT = 9364;

export default {
  mode: "auto",
  port: PORT,
  pm2: {
    script: "./service/server.js",
    env: { PORT: String(PORT) },
    autorestart: true,
  },
  urls({ host, port }) {
    return {
      healthUrl: `http://${host}:${port}/health`,
    };
  },
};
