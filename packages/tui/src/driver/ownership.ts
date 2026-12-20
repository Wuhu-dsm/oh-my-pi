/** Windows 桌面宿主的输入绑定。OMP 仍拥有全部业务状态。 */
import type { InputEvent } from "./contract";
import { decodeInput } from "./input/decoder";

interface Binding {
	/** 本次宿主进程的随机身份。 */
	host: string;
	/** 由 OMP 生成的当前根标识。 */
	root: string;
	/** 拥有输入权的窗口。 */
	window: string;
	/** 本次授权，刷新、移交或改变根都会替换。 */
	epoch: string;
	/** 当前审批控件的挂载标识，无审批时为空。 */
	approval: string;
}

const host = crypto.randomUUID();
// 向导早于 RPC，仅启动者可操作。拿到当前根后永久作废。
let wizard = process.env.WIN_PROOF_WIZARD;
delete process.env.WIN_PROOF_WIZARD;
let owner = "main";
let epoch = crypto.randomUUID();
let approval = "";
let rejected = 0;
let currentRoot: () => string | undefined = () => undefined;

/** 由宿主读取原生根与切换状态。回调返回空值时暂停业务输入。 */
export function connectRoot(read: () => string | undefined): void {
	wizard = undefined;
	currentRoot = read;
}

/** 同根重连和 A→B→A 也必须产生新授权。 */
export function invalidate(): void {
	epoch = crypto.randomUUID();
}

/** 使用 M0 控件自身的 key，将按键、粘贴与点击都限定到同一次挂载。 */
export function mountApproval(key: string): () => void {
	approval = key;
	return () => {
		if (approval === key) approval = "";
	};
}

function binding(): Binding | null {
	const root = currentRoot();
	return root ? { host, root, window: owner, epoch, approval } : null;
}

/** 仅供可信的宿主连接读取当前授权和负向验证计数。 */
export function inspectInput() {
	return {
		/** 切换中不签发授权。 */
		binding: binding(),
		/** 在原生回调前实际拒绝的输入次数。 */
		rejected,
	};
}

/** 输入产生后不得在队列或传输层补写当前值。 */
export function accepts(value: unknown): boolean {
	const now = binding();
	return !!now && typeof value === "object" && value !== null &&
		"host" in value && value.host === now.host && "root" in value && value.root === now.root &&
		"window" in value && value.window === now.window && "epoch" in value && value.epoch === now.epoch &&
		"approval" in value && value.approval === now.approval;
}

/** 分支事务中 currentRoot 暂停签发授权。仅已进入事务的调用能继续核验原租约。 */
export function branchLease(value: unknown): () => boolean {
	const original = binding();
	if (!original || original.approval || !accepts(value)) return () => false;
	return () => original.epoch === epoch && original.window === owner && !approval;
}

/** 刷新与移交由 Rust 的受限通道发起，过期授权不得再次移交。 */
export function transfer(previous: unknown, next: unknown) {
	if (!accepts(previous) || typeof next !== "string" || !/^[a-z0-9-]+$/.test(next)) {
		throw Error("输入授权无效");
	}
	owner = next;
	invalidate();
	return inspectInput();
}

/** 实验驱动每包一个完整动作。握手和确认照常处理，其他输入须先核对授权。 */
export function receiveBound(event: InputEvent, deliver: (input: InputEvent) => void): void {
	if (event.type === "tsp" && !("c" in event.params || "m" in event.params)) {
		if (event.verb === "r") return deliver(event);
		let body: unknown;
		try {
			body = JSON.parse(event.body);
		} catch {
			rejected++;
			return;
		}
		if (event.verb === "e" && typeof body === "object" && body && "ev" in body && body.ev === "ack") {
			return deliver(event);
		}
		if (wizard && event.params.wizard === wizard && Object.keys(event.params).length === 1) {
			if (event.verb === "setup" && (body === "\x1b" || (body === "\r" && process.env.TERM_PROGRAM !== "omp-bot"))) {
				const [key] = decodeInput(body);
				if (key?.type === "key") return deliver(key);
			}
			// 桌面只激活原生更新列表中的直接子项。表面与挂载仍由 NativeBackend 核验。
			const list = "main/0/scene/body:auto-update/0/1/list";
			if (process.env.TERM_PROGRAM === "omp-bot" && event.verb === "e" && body && typeof body === "object" &&
				Object.keys(body).length === 4 && "ev" in body && body.ev === "activate" &&
				"sf" in body && typeof body.sf === "string" && /^s:[1-9]\d*$/.test(body.sf) &&
				"id" in body && body.id === list && "item" in body &&
				(body.item === list + "/auto" || body.item === list + "/notify")) {
				wizard = undefined;
				return deliver(event);
			}
		}
		if (accepts(event.params)) {
			if (event.verb === "e") return deliver(event);
			if (event.verb === "raw" && typeof body === "string") {
				const [input, extra] = decodeInput(body);
				if (!extra && input && (input.type === "key" || input.type === "paste")) return deliver(input);
			}
		}
	}
	rejected++;
}
