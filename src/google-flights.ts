function varint(value: number | bigint): Buffer {
  let n = BigInt(value);
  const bytes: number[] = [];

  if (n < 0n) throw new Error("Negative varint");

  while (n > 127n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }

  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function integer(field: number, value: number): Buffer {
  return Buffer.concat([
    varint(field * 8),
    varint(value),
  ]);
}

function message(field: number, value: string | Buffer): Buffer {
  const data = Buffer.from(value);

  return Buffer.concat([
    varint(field * 8 + 2),
    varint(data.length),
    data,
  ]);
}

function airport(code: string): Buffer {
  const normalized = code.trim().toUpperCase();

  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new Error(`Invalid airport code: ${code}`);
  }

  return Buffer.concat([
    integer(1, 1),
    message(2, normalized),
  ]);
}

function validateDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date: ${date}`);
  }

  const parsed = new Date(`${date}T00:00:00Z`);

  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date
  ) {
    throw new Error(`Invalid calendar date: ${date}`);
  }
}

export interface FlightLeg {
  origins: string[];
  destinations: string[];
  date: string;
}

export interface FlightSearch {
  legs: FlightLeg[];
  adults: number;
  tripType: "oneWay" | "roundTrip" | "multiCity";
  cabin?: 1 | 2 | 3 | 4;
}

function encodeLeg(leg: FlightLeg): Buffer {
  validateDate(leg.date);

  if (!leg.origins.length || !leg.destinations.length) {
    throw new Error("Each leg requires airports");
  }

  return message(3, Buffer.concat([
    message(2, leg.date),
    ...leg.origins.map(code =>
      message(13, airport(code))
    ),
    ...leg.destinations.map(code =>
      message(14, airport(code))
    ),
  ]));
}

export function googleFlightsUrl(
  search: FlightSearch
): string {
  const { legs, adults, tripType } = search;
  const cabin = search.cabin ?? 1;

  if (!Number.isInteger(adults) || adults < 1 || adults > 9) {
    throw new Error("Adults must be an integer from 1 to 9");
  }

  if (![1, 2, 3, 4].includes(cabin)) {
    throw new Error("Invalid cabin class");
  }

  if (
    (tripType === "oneWay" && legs.length !== 1) ||
    (tripType === "roundTrip" && legs.length !== 2) ||
    (tripType === "multiCity" && legs.length < 2)
  ) {
    throw new Error("Invalid number of flight legs");
  }

  for (let i = 1; i < legs.length; i++) {
    if (legs[i]!.date < legs[i - 1]!.date) {
      throw new Error("Flight dates must be chronological");
    }
  }

  const trip = {
    roundTrip: 1,
    oneWay: 2,
    multiCity: 3,
  }[tripType];

  const data = Buffer.concat([
    integer(1, 28),
    integer(2, 2),

    ...legs.map(encodeLeg),

    ...Array.from(
      { length: adults },
      () => integer(8, 1)
    ),

    integer(9, cabin),
    integer(14, 1),

    message(16, Buffer.from(
      "08ffffffffffffffffff01",
      "hex"
    )),

    integer(19, trip),
  ]);

  return (
    "https://www.google.com/travel/flights/search" +
    "?tfs=" + data.toString("base64url") +
    "&hl=en-US&gl=US&curr=USD"
  );
}

export function roundTripUrl(
  origin: string,
  destination: string,
  departureDate: string,
  returnDate: string,
  adults: number = 1
): string {
  return googleFlightsUrl({
    tripType: "roundTrip",
    adults,
    legs: [
      {
        origins: [origin],
        destinations: [destination],
        date: departureDate,
      },
      {
        origins: [destination],
        destinations: [origin],
        date: returnDate,
      },
    ],
  });
}
