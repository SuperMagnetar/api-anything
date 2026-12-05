
function varint(n) {
    n = BigInt(n);
    const bytes = [];

    while (n > 127n) {
        bytes.push(Number(n & 127n) | 128);
        n >>= 7n;
    }

    bytes.push(Number(n));
    return Buffer.from(bytes);
}

function integer(field, value) {
    return Buffer.concat([
        varint(field * 8),
        varint(value)
    ]);
}

function message(field, value) {
    const data = Buffer.from(value);

    return Buffer.concat([
        varint(field * 8 + 2),
        varint(data.length),
        data
    ]);
}

function airport(code) {
    return Buffer.concat([
        integer(1, 1),
        message(2, code.toUpperCase())
    ]);
}

function leg(origin, destination, date) {
    return message(3, Buffer.concat([
        message(2, date),
        message(13, airport(origin)),
        message(14, airport(destination))
    ]));
}

function roundTrip(origin, destination,
                   departure, returning, adults = 1) {

    const data = Buffer.concat([
        integer(1, 28),
        integer(2, 2),

        leg(origin, destination, departure),
        leg(destination, origin, returning),

        ...Array.from(
            { length: adults },
            () => integer(8, 1)
        ),

        integer(9, 1),
        integer(14, 1),

        message(16, Buffer.from(
            '08ffffffffffffffffff01', 'hex'
        )),

        integer(19, 1)
    ]);

    return 'https://www.google.com/travel/flights/search'
        + '?tfs=' + data.toString('base64url')
        + '&hl=en-US&gl=US&curr=USD';
}

module.exports = { roundTrip };

if (require.main === module) {
    for (const origin of [
        'SWO', 'OKC', 'TUL', 'ICT', 'DFW'
    ]) {
        console.log(origin);
        console.log(roundTrip(
            origin, 'FCO',
            '2027-04-12',
            '2027-04-22',
            3
        ));
        console.log();
    }
}
