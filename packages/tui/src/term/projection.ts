/** 在同一棵界面树上按需生成只读终端帧，供原录制链消费。 */
import type { FramePlan, TerminalDriver } from "../driver/contract";
import type { HostOptions, PresentedFrame } from "../host";
import { TermBackend } from "./backend";

type Observer = (frame: PresentedFrame) => void;

/** 复用宿主的帧转换，只在有订阅者时启用终端绘制器。 */
export function rowProjection(
	options: HostOptions,
	driver: TerminalDriver,
	tap: (driver: TerminalDriver, notify: Observer) => TerminalDriver,
) {
	const listeners = new Set<Observer>();
	let backend: TermBackend | undefined;

	function stop() {
		backend?.stop();
		backend = undefined;
		listeners.clear();
	}

	function subscribe(listener: Observer) {
		listeners.add(listener);
		if (!backend) {
			options.beforeTerminalRenderer?.();
			// 只读取尺寸和能力，禁止第二次消费按键或向协议管道写入终端序列。
			const sink: TerminalDriver = Object.create(driver, {
				onInput: { value: () => () => {} },
				resetDisplay: { value: () => {} },
				writeRaw: { value: () => {} },
				images: { value: undefined },
				present: { value: (frame: FramePlan) => frame.history?.id },
			});
			// 初始化会重放历史。和原 seedFrame 一样只保留首帧可见区。
			let first = true;
			const passive = tap(sink, frame => {
				const shown = first ? { ...frame, history: [], reset: false } : frame;
				first = false;
				for (const observe of listeners) observe(shown);
			});
			backend = new TermBackend({ ...options, driver: passive });
			backend.start();
		} else backend.requestRender();
		return () => {
			if (listeners.delete(listener) && !listeners.size) stop();
		};
	}
	return { stop, subscribe };
}
