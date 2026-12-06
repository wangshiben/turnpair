export function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...fields }));
}
