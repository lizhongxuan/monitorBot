// PA-18: loaded with --import into the server and worker the launcher starts.
// The launcher holds an IPC channel to each child. If the launcher dies, even
// by kill -9, the channel closes and the child stops itself the normal way
// (SIGTERM), so no orphan keeps the port or a job lease after a restart.
if (process.channel) {
  process.channel.unref();
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
}
export {};
