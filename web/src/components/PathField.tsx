import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { tr } from '../lib/i18n.ts';
import { shortPath } from '../lib/path.ts';

/** A path that reads at a glance and can still be seen and copied whole. */
export function PathField({ label, path }: { label: string; path: string }) {
  const [copied, setCopied] = useState(false);
  const short = shortPath(path);
  return (
    <div className="tf-path">
      <span>{label}</span>
      <div>
        <strong className="tf-clamp-1" title={path}>{short}</strong>
        <button type="button" className="tf-btn tf-btn-sm tf-btn-ghost"
          onClick={() => void navigator.clipboard.writeText(path).then(() => setCopied(true), () => setCopied(false))}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          <span>{copied ? tr('已复制') : tr('复制')}</span>
        </button>
      </div>
      {short !== path && (
        <details>
          <summary>{tr('完整路径')}</summary>
          <code>{path}</code>
        </details>
      )}
    </div>
  );
}
