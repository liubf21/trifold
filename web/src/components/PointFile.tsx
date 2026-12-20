import { ATTACHMENT_NAME } from '../../../shared/types.ts';
import { ExternalLink, FileText, X } from 'lucide-react';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { tr } from '../lib/i18n.ts';
import { PathField } from './PathField.tsx';

export const RemoteFiles = createContext(false);
const web = /^https?:\/\//i;

export function fileUrl(value: string) {
  if (web.test(value) || /^file:\/|^[a-z]:[\\/]/i.test(value)) return value;
  return /^(?:[a-z][\w+.-]*:|[\\/]{2})/i.test(value) ? '' : value;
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
  const external = web.test(path);
  const artifact = children === undefined && alt === undefined;
  const label = path.replace(/^file:\/\//i, '');
  const name = label.split(/[\\/]/).pop() || label;
  if (path.startsWith('/api/attachments/') && ATTACHMENT_NAME.test(path.slice('/api/attachments/'.length))) {
    return failed === path ? <span>{alt || name}</span>
      : <Thumbnail src={path} small alt={alt || name} onError={() => setFailed(path)} />;
  }
  if (!fileUrl(path) || (artifact && !external && !/[\\/]|\.\w+$/.test(label))) {
    return <span className="tf-badge tf-mono" style={{ maxWidth: '100%' }} title={path}>
      <span className="tf-clamp-1">{path}</span>
    </span>;
  }
  if (!external && remote) {
    return <span className="tf-remote-file"><PathField label={tr('远程文件，无法预览')} path={path} /></span>;
  }
  const href = external ? path : '/api/points/' + encodeURIComponent(pointId) + '/file?path=' + encodeURIComponent(path);
  if (!external && failed !== href && (alt !== undefined || /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(label))) {
    return <Thumbnail key={href} src={href} alt={alt || name} small={artifact} onError={() => setFailed(href)} />;
  }
  const link = { href, target: '_blank', rel: 'noopener noreferrer', title: path };
  if (!artifact && failed !== href) {
    return <a {...link} className="tf-md-link">{external ? children || alt || path :
      <code className="tf-md-code">{children || name}</code>}</a>;
  }
  const dir = label.slice(0, -name.length);
  return (
    <a {...link} className="tf-file-card">
      <FileText size={17} />
      <span>
        <span className="tf-clamp-1">{external ? path : name}</span>
        {!external && dir && <small className="tf-clamp-1">{dir}</small>}
      </span>
      <ExternalLink size={13} />
    </a>
  );
}
