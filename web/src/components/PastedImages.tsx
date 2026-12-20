import { X } from 'lucide-react';
import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { tr } from '../lib/i18n.ts';
import { IMAGE_FORMATS, MAX_IMAGE_BYTES, type HarnessKind } from '../../../shared/types.ts';
import { Thumbnail } from './PointFile.tsx';

const keys = new WeakMap<File, number>();
let nextKey = 0;

function LocalImage({ file, index }: { file: File; index: number }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    setFailed(false);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  if (failed) return <span role="alert">{tr('无法预览图片')}</span>;
  return url && <Thumbnail src={url} small alt={tr('粘贴的图片 {0}', index + 1)} onError={() => setFailed(true)} />;
}

export function usePastedImages(harness?: HarnessKind, initial: File[] = [], reason = '', saved = false) {
  const [files, setFiles] = useState(initial);
  const [error, setError] = useState('');
  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const images = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    if (reason) return setError(reason);
    if (images.some(file => !file.size || !Object.hasOwn(IMAGE_FORMATS, file.type))) {
      return setError(tr('仅支持 PNG、JPEG、GIF 和 WebP 图片。'));
    }
    const next = [...files, ...images];
    if (images.some(file => file.size > MAX_IMAGE_BYTES)) {
      return setError(tr('每张图片不能超过 10 MiB。'));
    }
    setError('');
    for (const file of images) keys.set(file, ++nextKey);
    setFiles(next);
    return true;
  }
  const blocked = (files.length > 0 || saved) && harness === 'cursor';
  const warning = error || (blocked && tr('Cursor 无法读取图片。可保存，或切换执行器后运行。'));
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notice.current) return;
    const frame = requestAnimationFrame(() => notice.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [files.length, warning]);
  function preview(disabled: boolean) {
    return <>
      {files.length > 0 && <div className="tf-pasted-images">
        {files.map((file, index) => (
          <div key={keys.get(file)}>
            <LocalImage file={file} index={index} />
            <button type="button" className="tf-icon-btn" disabled={disabled}
              aria-label={tr('移除图片 {0}', index + 1)} onClick={() => {
                setFiles(files.filter((_, i) => i !== index));
                setError('');
              }}><X size={16} /></button>
          </div>
        ))}
      </div>}
      {(warning || files.length > 0) && (
        <div ref={notice} className={warning ? 'tf-decision-note' : 'tf-meta'} role={error ? 'alert' : 'status'}>
          {warning || tr('图片随文字保存。')}
        </div>
      )}
    </>;
  }
  return { files, setFiles, onPaste, preview, blocked };
}
