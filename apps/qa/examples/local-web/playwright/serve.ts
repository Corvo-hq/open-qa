import { startApp } from "../server";

const app = await startApp();
console.log(app.url);
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void app.close());
