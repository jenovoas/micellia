import { describe, expect, it } from "vitest";
import { S60 } from "../src/admin/s60";

describe("S60", () => {
    it("convierte valores decimales a partes sexagesimales", () => {
        expect(S60.fromFloat(19.5).toString()).toBe("19° 30' 0\" 0'''");
        expect(S60.fromFloat(92.15).toParts()).toEqual({
            units: 92,
            minutes: 9,
            seconds: 0,
            thirds: 0,
        });
    });

    it("conserva el signo y los tercios", () => {
        expect(new S60(-(20 * S60.SCALE + 3 * 3600 + 4 * 60 + 5)).toString()).toBe("-20° 3' 4\" 5'''");
        expect(new S60(59).toString()).toBe("0° 0' 0\" 59'''");
    });
});
