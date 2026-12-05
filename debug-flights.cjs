
const { chromium } = require('playwright-core');
const fs = require('fs');

const output = '/home/api/flight-debug';

fs.mkdirSync(output, {
    recursive: true,
    mode: 0o700
});

(async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        chromiumSandbox: true
    });

    try {
        const context = await browser.newContext({
            locale: 'en-US',
            viewport: { width: 1600, height: 1000 }
        });

        const page = await context.newPage();
        const pending = [];
        let count = 0;

        page.on('response', response => {
            const url = new URL(response.url());

            if (url.hostname !== 'www.google.com')
                return;

            if (!/FlightsFrontend|batchexecute/i.test(url.pathname))
                return;

            const id = ++count;

            console.log(
                `[${id}]`,
                response.request().method(),
                response.status(),
                url.pathname
            );

            pending.push((async () => {
                try {
                    const body = await response.text();

                    fs.writeFileSync(
                        `${output}/response-${id}.txt`,
                        body,
                        { mode: 0o600 }
                    );

                    console.log(
                        `    Response size: ${body.length} bytes`
                    );
                } catch (err) {
                    console.log(`    Error: ${err.message}`);
                }
            })());
        });

        const url = 'https://www.google.com/travel/flights'
            + '?q=Flights%20from%20SWO%20to%20FCO'
            + '%20on%202027-04-12%20one%20way'
            + '&hl=en-US&gl=US&curr=USD';

        console.log('Opening Google Flights...');

        const navigation = await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        console.log('HTTP status:', navigation?.status());

        await page.waitForTimeout(15000);

        console.log('\nPage title:', await page.title());

        console.log(
            '\nVisible page content:\n',
            (await page.locator('body').innerText()).slice(0, 6000)
        );

        await page.screenshot({
            path: `${output}/flights.png`,
            fullPage: true
        });

        await Promise.allSettled(pending);

        console.log('\nCaptured responses:', count);
        console.log('Files saved in:', output);

    } finally {
        await browser.close();
    }

})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
