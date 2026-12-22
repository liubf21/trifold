import { ATTACHMENT_NAME } from '../../../shared/types.ts';
import { ExternalLink, FileText, FolderOpen, X } from 'lucide-react';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, getErrorMessage, revealPointFile } from '../lib/api.ts';
import { tr } from '../lib/i18n.ts';
import { PathField } from './PathField.tsx';

export const RemoteFiles = createContext(false);
const web = /^https?:\/\//i;

export function fileUrl(value: string) {
  if (
    web.test(value) ||
    /^file:\/\/(?:localhost)?\//i.test(value) ||
    /^file:\/[^/]/i.test(value) ||
    /^[a-z]:[\\/]/i.test(value)
  ) return value;
  return /^(?:[a-z][\w+.-]*:|[\\/]{2})/i.test(value) ? '' : value;
}

function displayLocalPath(value: string): string {
  if (!/^file:/i.test(value)) return value;
  const stripped = value.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^file:/i, '');
  let decoded = stripped;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    // Keep original text when percent-encoding is malformed.
  }
  return decoded.replace(/^\/(?=[a-z]:[\\/])/i, '');
}

export function Thumbnail({ src, alt, small, onError }: {
  src: string; alt: string; small: boolean; onError: () => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="tf-thumbnail" type="button" aria-haspopup="dialog" title={alt}
      onClick={() => setOpen(true)}>
      <img src={src} alt={alt} onError={onError} style={{ width: small ? 72 : 180, height: small ? 72 : 128 }} loading="lazy" decoding="async" />
    </button>
    {open && createPortal(
      <dialog className="tf-image-preview" aria-label={alt} ref={el => { el?.showModal(); }}
        onKeyDown={e => e.stopPropagation()} onClose={() => setOpen(false)}
        onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
        <button type="button" className="tf-icon-btn" aria-label={tr('关闭')}
          onClick={e => e.currentTarget.closest('dialog')?.close()}><X size={18} /></button>
        <img src={src} alt={alt} onError={onError} />
      </dialog>, document.body)}
  </>;
}

export function PointFile({ pointId, path, alt, children }: {
  pointId: string; path: string; alt?: string; children?: ReactNode;
}) {
  const remote = useContext(RemoteFiles);
  const [failed, setFailed] = useState('');
  const [revealState, setRevealState] = useState<{
    path: string;
    pending?: boolean;
    error?: string;
    unavailable?: boolean;
  }>();
  const external = web.test(path);
  const artifact = children === undefined && alt === undefined;
  const label = external ? path : displayLocalPath(path);
  const trimmed = !external && label.length > 1 ? label.replace(/[\\/]+$/, '') : label;
  const name = trimmed.split(/[\\/]/).pop() || trimmed;
  if (path.startsWith('/api/attachments/') && ATTACHMENT_NAME.test(path.slice('/api/attachments/'.length))) {
    return failed === path ? <span>{alt || name}</span>
      : <Thumbnail src={path} small alt={alt || name} onError={() => setFailed(path)} />;
  }
  if (!fileUrl(path) || (artifact && !external && !/[\\/]|\.\w+$/.test(trimmed))) {
    return <span className="tf-badge tf-mono" style={{ maxWidth: '100%' }} title={path}>
      <span className="tf-clamp-1">{path}</span>
    </span>;
  }
  if (!external && remote) {
    return <span className="tf-remote-file"><PathField label={tr('远程文件，无法预览')} path={path} /></span>;
  }
  const href = external ? path : '/api/points/' + encodeURIComponent(pointId) + '/file?path=' + encodeURIComponent(path);
  if (!external && failed !== href && (alt !== undefined || /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(trimmed))) {
    return <Thumbnail key={href} src={href} alt={alt || name} small={artifact} onError={() => setFailed(href)} />;
  }
  if (external) {
    const link = { href, target: '_blank', rel: 'noopener noreferrer', title: path };
    if (!artifact) {
      return <a {...link} className="tf-md-link">{children || alt || path}</a>;
    }
    return (
      <a {...link} className="tf-file-card">
        <FileText size={17} />
        <span>
          <span className="tf-clamp-1">{path}</span>
        </span>
        <ExternalLink size={13} />
      </a>
    );
  }

  const currentReveal = revealState?.path === path ? revealState : undefined;
  const revealTitle = tr('在文件管理器中显示：{0}', label);

  async function reveal() {
    if (currentReveal?.pending) return;
    setRevealState({ path, pending: true });
    try {
      await revealPointFile(pointId, path);
      setRevealState(undefined);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      const error = status === 404
        ? tr('未找到本地文件或目录')
        : status === 501
          ? tr('当前环境无法打开文件管理器')
          : status === 409
            ? tr('远程文件，无法打开本地文件管理器')
            : getErrorMessage(err);
      setRevealState({ path, error, unavailable: status === 501 });
    }
  }

  if (!artifact && failed !== href) {
    return (
      <>
        <button
          type="button"
          className="tf-md-link tf-local-file-btn"
          title={revealTitle}
          data-file-path={path}
          disabled={currentReveal?.pending}
          onClick={() => void reveal()}
        >
          <code className="tf-md-code">{children || name}</code>
        </button>
        {currentReveal?.error && (
          <span className="tf-file-error" role="alert">
            {' '}({currentReveal.error}
            {currentReveal.unavailable && <> · <a href={href} target="_blank" rel="noopener noreferrer" className="tf-md-link">{tr('浏览器打开')}</a></>})
          </span>
        )}
      </>
    );
  }

  const dir = trimmed.slice(0, -name.length);
  const card = (
    <button
      type="button"
      className="tf-file-card"
      title={revealTitle}
      data-file-path={path}
      disabled={currentReveal?.pending}
      onClick={() => void reveal()}
    >
      <FileText size={17} />
      <span>
        <span className="tf-clamp-1">{name}</span>
        {dir && <small className="tf-clamp-1">{dir}</small>}
        {currentReveal?.error && <small className="tf-file-error" role="alert">{currentReveal.error}</small>}
      </span>
      <FolderOpen size={13} />
    </button>
  );
  if (!currentReveal?.unavailable) return card;
  return (
    <span className="tf-file-card-wrap">
      {card}
      <a href={href} target="_blank" rel="noopener noreferrer" className="tf-md-link tf-file-fallback-link">
        {tr('浏览器打开')}
      </a>
    </span>
  );
}
