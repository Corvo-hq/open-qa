import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("installs resource limits and rejects high-risk native syscalls before exec", async () => {
  const probe = `
import ctypes, errno, json, mmap, platform, resource
libc = ctypes.CDLL(None, use_errno=True)
# Independent ABI numbers: inspection/signals, mount/unshare/setns, kernel APIs, priority.
calls = {
  "x86_64": [101,310,311,434,424,129,297,165,166,272,308,155,161,321,298,250,248,249,323,246,320,175,313,176,425,426,427,141],
  "aarch64": [117,270,271,434,424,138,240,40,39,97,268,41,51,280,241,219,217,218,282,104,294,105,273,106,425,426,427,140],
}[platform.machine()]
for call in calls:
  ctypes.set_errno(0)
  result = libc.syscall(call, -1, -1, -1, -1, -1, -1)
  assert result == -1 and ctypes.get_errno() == errno.EPERM, (call, result, ctypes.get_errno())
assert resource.getrlimit(resource.RLIMIT_NOFILE) == (128,128)
assert resource.getrlimit(resource.RLIMIT_FSIZE) == (64*1024**2,64*1024**2)
assert resource.getrlimit(resource.RLIMIT_AS) == (2*1024**3,2*1024**3)
try:
  mmap.mmap(-1, 3*1024**3, prot=0)
  raise AssertionError("address space unbounded")
except OSError as error:
  assert error.errno == errno.ENOMEM
print(json.dumps({"denied": len(calls)}))
`;
  const { stdout } = await promisify(execFile)("/usr/bin/python3", [
    "-I",
    "-S",
    new URL("./program-sandbox.py", import.meta.url).pathname,
    String(process.pid),
    "/usr/bin/python3",
    "-I",
    "-S",
    "-c",
    probe,
  ]);
  expect(JSON.parse(stdout)).toEqual({ denied: 28 });
});
