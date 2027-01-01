import { useEffect, useRef, useState } from 'react';
import { save, invoke } from '@/platform/adapter';
import { pinCpuLayers, rescueCpuLayer } from '@/document/cpuRescue';
import { useDocumentStore } from '@/stores/document';
import { flushSync } from 'react-dom';
import {
  documentNeedsRecovery,
  documentTarget,
  requireDocumentRecovery,
  sameDocument,
} from '@/document/transactions';
import { rebuildFromCheckpoint } from '@/stores/file';
import { useToastStore } from '@/stores/toast';

export function DeviceRecovery({ remount }: { remount: () => void }) {
  const [owner, setOwner] = useState<ReturnType<typeof documentTarget>>();
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState('');
  const retained = useRef<Awaited<ReturnType<typeof pinCpuLayers>>>();
  const [selected, setSelected] = useState('');
  const running = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const lost = () => {
      const target = documentTarget();
      requireDocumentRecovery(target);
      // Canvas also advances the device generation during this event.
      queueMicrotask(() => {
        if (documentTarget().docId !== target.docId) return;
        setPaused(false);
        setOwner(documentTarget());
        if (!running.current) setStatus('');
      });
    };
    window.addEventListener('sutu:gpu-device-lost', lost, true);
    return () => window.removeEventListener('sutu:gpu-device-lost', lost, true);
  }, []);
  useEffect(() => {
    if (owner && !paused) dialog.current?.showModal();
  }, [owner, paused]);
  if (!owner) return null;
  async function salvage() {
    if (!owner || running.current) return;
    running.current = true;
    setStatus('正在读取当前图层的 CPU 副本…');
    try {
      const id = selected || useDocumentStore.getState().activeLayerId;
      if (!id) throw Error('NO_ACTIVE_LAYER');
      const blob = retained.current?.get(id)?.blob ?? (await rescueCpuLayer(owner, id));
      const path = await save({
        defaultPath: 'CPU-recovery-' + Date.now() + '.png',
        filters: [{ name: 'PNG', extensions: ['png'] }],
      });
      if (!path) {
        setStatus('已取消另存。');
        return;
      }
      if (!sameDocument(owner) || !path.toLowerCase().endsWith('.png'))
        throw Error('INVALID_TARGET');
      await invoke('write_binary_file', { path, bytes: new Uint8Array(await blob.arrayBuffer()) });
      setStatus('已另存 CPU 副本，请检查图像。当前文档仍暂停写入。');
    } catch (error) {
      setStatus('另存失败。' + String(error));
    } finally {
      running.current = false;
    }
  }
  async function recover() {
    if (running.current || !owner) return;
    running.current = true;
    setStatus('正在重建设备和画布…');
    try {
      if (!sameDocument(owner)) throw Error('DOCUMENT_CHANGED');
      if (!retained.current) {
        const copies = await pinCpuLayers(owner);
        retained.current = copies;
        const active = useDocumentStore.getState().activeLayerId;
        setSelected(active && copies.has(active) ? active : (copies.keys().next().value ?? ''));
      }
      if (!sameDocument(owner)) throw Error('DEVICE_CHANGED');
      const gpu = (await import('@/gpu/context')).GPUContext.getInstance();
      const ready = await gpu.initialize();
      const checkpoint = await rebuildFromCheckpoint(owner, () => flushSync(remount));
      retained.current = undefined;
      setSelected('');
      setOwner(undefined);
      useToastStore
        .getState()
        .pushToast(
          (ready && gpu.device ? '已重新取得 GPU 设备。' : 'GPU 不可用，尝试使用二维画布。') +
            `已恢复到 ${new Date(checkpoint.created).toLocaleString()} 的检查点，日志版本 ${checkpoint.revision}。旧 GPU 历史已丢弃，请核对后另存。`,
          { durationMs: 12000 }
        );
    } catch (error) {
      if (documentNeedsRecovery()) setOwner(documentTarget());
      setStatus('恢复失败，请保留本地恢复数据。未保存的内容可能丢失。' + String(error));
    } finally {
      running.current = false;
    }
  }
  if (paused)
    return (
      <button
        style={{ position: 'fixed', zIndex: 9999, top: 6, right: 10 }}
        onClick={() => (sameDocument(owner) ? setPaused(false) : setOwner(undefined))}
      >
        GPU 中断 · 写入暂停 · 查看恢复选项
      </button>
    );
  return (
    <dialog
      ref={dialog}
      style={{ maxWidth: 420, padding: 24 }}
      onCancel={(e) => e.preventDefault()}
    >
      <h2>GPU 连接中断</h2>
      <p>
        已暂停写入。重新加载会替换当前画布。只能恢复此文档最近可用的本地检查点和有效日志，近期编辑和撤销记录可能丢失。
      </p>
      <p>
        没有恢复点时也可单独抢救当前栅格层。CPU 副本可能过期、空白或不完整，不含其他图层和历史。
      </p>
      {!!retained.current?.size && (
        <label>
          重建前保留的 CPU 图层
          <select
            data-testid="rescue-layers"
            value={selected}
            disabled={running.current}
            onChange={(e) => setSelected(e.target.value)}
          >
            {[...retained.current].map(([id, entry]) => (
              <option key={id} value={id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <button onClick={() => void salvage()} disabled={running.current}>
        {selected ? '另存保留的 CPU 图层为 PNG' : '另存当前层 CPU 副本为 PNG'}
      </button>
      <p role="status">{status}</p>
      <button
        data-testid="recover-device"
        disabled={running.current}
        onClick={() => void recover()}
      >
        重新加载恢复点
      </button>
      <button disabled={running.current} onClick={() => setPaused(true)}>
        保持暂停
      </button>
    </dialog>
  );
}
