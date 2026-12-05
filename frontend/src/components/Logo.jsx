// The CodeCraft GH mark: an open ring with an orange arrowhead around </>.
// `onDark` draws the ring in white for the navy brand bar; otherwise it follows the text colour.
export const BRAND_ORANGE = '#f26522';

export default function Logo({ size = 22, onDark = false }) {
  return (
    <svg width={size} height={size} viewBox="9 12 46 46" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M40.3 17.8A18.5 18.5 0 1 0 48.7 30.3" stroke={onDark ? '#ffffff' : 'var(--color-text)'} strokeWidth="5" strokeLinecap="round" />
      <path d="M37.9 23.7L53.5 17.9L50.7 35.7Z" fill={BRAND_ORANGE} />
      <g stroke={BRAND_ORANGE} strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M25.5 29.1L21.7 33.5L25.5 37.9" />
        <path d="M32.1 27.5L28.7 39.5" />
        <path d="M35.3 29.1L39.1 33.5L35.3 37.9" />
      </g>
    </svg>
  );
}
