import { join } from "node:path";
import { promisify } from "node:util";
import { address, decode, load, type KoffiFunc } from "koffi";

// Loaded only when the first Windows loopback connection needs authorization.
const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const ipHelper = load(join(system, "iphlpapi.dll"));
const kernel = load(join(system, "kernel32.dll"));
const security = load(join(system, "advapi32.dll"));

const getExtendedTcpTable: KoffiFunc<
  (
    table: Buffer,
    size: Uint32Array,
    sort: number,
    family: number,
    tableClass: number,
    reserved: number,
  ) => number
> = ipHelper.func(
  "uint32_t __stdcall GetExtendedTcpTable(void *, uint32_t *, int, uint32_t, int, uint32_t)",
);
const queryTable = promisify(getExtendedTcpTable.async);
const openProcess = kernel.func("void * __stdcall OpenProcess(uint32_t, int, uint32_t)");
const closeHandle = kernel.func("int __stdcall CloseHandle(void *)");
const openProcessToken = security.func(
  "int __stdcall OpenProcessToken(void *, uint32_t, _Out_ void **)",
);
const getTokenInformation = security.func(
  "int __stdcall GetTokenInformation(void *, int, void *, uint32_t, uint32_t *)",
);
const getLengthSid = security.func("uint32_t __stdcall GetLengthSid(void *)");

const AF_INET = 2;
const TCP_TABLE_OWNER_PID_CONNECTIONS = 4;
const ERROR_INSUFFICIENT_BUFFER = 122;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const TOKEN_QUERY = 0x0008;
const TOKEN_USER = 1;

export async function readTcpTable(): Promise<Buffer> {
  // Query off the Electron main thread. Connections can appear while the table grows.
  let capacity = 64 * 1024;
  while (capacity <= 16 * 1024 * 1024) {
    const table = Buffer.alloc(capacity);
    const size = new Uint32Array([capacity]);
    const code = await queryTable(table, size, 0, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
    if (code === 0) return table.subarray(0, size[0]);
    if (code !== ERROR_INSUFFICIENT_BUFFER) {
      throw Object.assign(new Error("GetExtendedTcpTable failed"), { code });
    }
    capacity = Math.max(capacity * 2, size[0]);
  }
  throw new Error("Windows TCP table exceeds the lookup limit");
}

export function getUserSid(pid: number): Buffer | null {
  const processHandle: bigint | null = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!processHandle) return null;
  const token: [bigint | null] = [null];
  try {
    if (!openProcessToken(processHandle, TOKEN_QUERY, token)) return null;
  } finally {
    closeHandle(processHandle);
  }
  if (!token[0]) return null;
  try {
    // TOKEN_USER begins with a pointer into the same buffer. Compare only the SID,
    // excluding the pointer, attributes and any alignment padding.
    const user = Buffer.alloc(128); // SID_AND_ATTRIBUTES plus SECURITY_MAX_SID_SIZE (68 bytes).
    const size = new Uint32Array(1);
    if (!getTokenInformation(token[0], TOKEN_USER, user, user.length, size)) return null;
    const pointer: bigint | null = decode(user, "void *");
    if (!pointer) return null;
    const offset = Number(pointer - address(user));
    if (offset < 0 || offset + 8 > size[0] || size[0] > user.length) return null;
    const sid = user.subarray(offset, size[0]);
    const length: number = getLengthSid(sid);
    return length >= 8 && length <= sid.length ? sid.subarray(0, length) : null;
  } finally {
    closeHandle(token[0]);
  }
}
