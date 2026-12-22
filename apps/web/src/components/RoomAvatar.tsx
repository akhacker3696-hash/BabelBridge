/**
 * A small, neutral room avatar: a 5×5 mirrored pattern drawn from the room id.
 *
 * It is a pure function of the room id, so every member sees the same picture for the
 * same room, and it stays the same after a reload. No network call, no image file, no
 * dependency: the SVG is a few rectangles in the current text colour, so it follows the
 * light and dark theme without its own palette.
 */

type Props = {
  readonly roomId: string;
  readonly size?: number;
};

/** FNV-1a over the id, so a UUID gives a stable, well-spread seed. */
function seedFrom(text: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

/** Next value from a small xorshift generator, so each cell is independent. */
function nextSeed(seed: number): number {
  let next = seed === 0 ? 1 : seed;
  next ^= next << 13;
  next ^= next >>> 17;
  next ^= next << 5;
  return next >>> 0;
}

/** 15 bits: the left three columns of rows 0–4, mirrored to the right two columns. */
function pattern(roomId: string): boolean[] {
  let seed = seedFrom(roomId);
  const cells: boolean[] = [];
  for (let row = 0; row < 5; row += 1) {
    seed = nextSeed(seed);
    for (let col = 0; col < 3; col += 1) {
      cells[row * 5 + col] = ((seed >>> col) & 1) === 1;
    }
    cells[row * 5 + 3] = cells[row * 5 + 1] === true;
    cells[row * 5 + 4] = cells[row * 5 + 0] === true;
  }
  // An empty picture looks broken; light one centre cell if that happens.
  if (!cells.some(Boolean)) cells[2 * 5 + 2] = true;
  return cells;
}

export function RoomAvatar({ roomId, size = 28 }: Props): JSX.Element {
  const cells = pattern(roomId);
  const cell = 5;

  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-md bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 25 25" width={size - 10} height={size - 10} role="presentation">
        {cells.map((on, index) =>
          on ? (
            <rect
              key={index}
              x={(index % 5) * cell}
              y={Math.floor(index / 5) * cell}
              width={cell}
              height={cell}
              fill="currentColor"
            />
          ) : null,
        )}
      </svg>
    </span>
  );
}
