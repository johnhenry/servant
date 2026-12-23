import "../event.mjs";
import { start } from "../controls.mjs";
const SERVER_LOCATION = "./_events.mjs";
const PORT = 8081;
start({ port: PORT });
import(SERVER_LOCATION);
console.log(`Listening on port ${PORT}`);
