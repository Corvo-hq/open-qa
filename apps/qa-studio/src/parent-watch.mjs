// A pipe survives SIGKILL of the launcher only until its last writer closes.
process.stdin.once("end", () => {
  setTimeout(() => process.exit(1), 2000).unref();
  process.kill(process.pid, "SIGTERM");
});
process.stdin.resume();
