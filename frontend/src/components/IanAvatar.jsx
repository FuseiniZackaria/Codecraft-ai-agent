import Logo from './Logo';

// Ian's picture is the CodeCraft logo, sized to fit the round frame around it.
export default function IanAvatar({ size = 22 }) {
  return (
    <span className="w-full h-full rounded-full flex items-center justify-center" aria-hidden="true">
      <Logo size={size} />
    </span>
  );
}
