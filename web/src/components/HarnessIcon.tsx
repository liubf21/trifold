import type { HarnessKind } from '../../../shared/types.ts';

// From lobehub/lobe-icons (MIT, see web/public/harness/LICENSE.txt). The logos are trademarks of their owners.
const CURSOR = 'M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z';

/** The tool that runs a step. Always shown with its name. */
export function HarnessIcon({ kind, size = 16 }: { kind: HarnessKind; size?: number }) {
  // Cursor's logo is black or white, so it takes the colour of the text beside it.
  if (kind === 'cursor') return (
    <svg className="tf-harness-icon" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" aria-hidden="true">
      <path d={CURSOR} />
    </svg>
  );
  return <img className="tf-harness-icon" src={`/harness/${kind}.svg`} width={size} height={size} alt="" />;
}
