/** Aritmética sexagesimal S60 usada por la telemetría Yatra. */
export class S60 {
  static readonly SCALE = 216000; // 60^3

  constructor(readonly raw: number) {}

  static fromFloat(value: number): S60 {
    return new S60(Math.round(value * S60.SCALE));
  }

  toParts(): { units: number; minutes: number; seconds: number; thirds: number } {
    const absRaw = Math.abs(this.raw);
    const units = Math.floor(absRaw / S60.SCALE);
    let remainder = absRaw % S60.SCALE;

    const minutes = Math.floor(remainder / 3600);
    remainder %= 3600;

    const seconds = Math.floor(remainder / 60);
    const thirds = remainder % 60;

    return {
      units: this.raw < 0 ? -units : units,
      minutes,
      seconds,
      thirds,
    };
  }

  toString(): string {
    const { units, minutes, seconds, thirds } = this.toParts();
    return `${units}° ${minutes}' ${seconds}" ${thirds}'''`;
  }
}
