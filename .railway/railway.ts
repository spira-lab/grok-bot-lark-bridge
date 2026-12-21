import { defineRailway, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const data = volume("bridge-data", {
    sizeMB: 1024,
  });

  const bridge = service("grok-bot-lark-bridge", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    },
    healthcheck: "/healthz",
    healthcheckTimeout: 120,
    replicas: 1,
    volumeMounts: {
      "/data": data,
    },
    env: {
      NODE_ENV: "production",
      BRIDGE_DATA_DIR: "/data",
      LARK_INGRESS: "http",
    },
  });

  return project("grok-bot-lark-bridge", {
    variables: { managed: false },
    resources: [bridge, data],
  });
});
