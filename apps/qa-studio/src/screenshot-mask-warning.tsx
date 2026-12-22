export function ScreenshotMaskWarning({
  recorded,
  masked,
}: {
  recorded: boolean;
  masked?: boolean;
}) {
  if (!recorded || masked === true) return null;
  return (
    <span className="block" data-unmasked-screenshots="">
      Screenshot masking unverified
    </span>
  );
}
