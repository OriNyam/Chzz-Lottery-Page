import type { Viewer } from "../types";

export function ViewerChip({
  viewer,
  inactive = false,
  prefix,
  className = "",
  onClick,
}: {
  viewer: Viewer;
  inactive?: boolean;
  prefix?: string;
  className?: string;
  onClick?: () => void;
}) {
  const content = (
    <>
      {prefix ? <strong>{prefix}</strong> : null}
      {viewer.badges.map((badge, index) => (
        <img key={`${badge}-${index}`} src={badge} alt="" />
      ))}
      <span>{viewer.nickname}</span>
      {viewer.subscribe ? <b>구독</b> : null}
    </>
  );
  const classes = `viewer-chip ${inactive ? "inactive" : ""} ${className}`;

  return onClick ? (
    <button
      className={`${classes} viewer-chip-button`}
      type="button"
      onClick={onClick}
      aria-label={`${viewer.nickname} 채팅 보기`}
    >
      {content}
    </button>
  ) : (
    <div className={classes}>{content}</div>
  );
}
