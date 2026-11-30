/* tests/aqi-fixtures.mjs -- Recorded AirNow and OpenAQ v3 payloads from
 * test-plan.json `fixtures`, pinned to 2026-11-27T22:00:00Z for offline tests.
 */

export const PINNED_NOW_ISO = '2026-11-27T22:00:00Z';
export const PINNED_NOW_MS = Date.parse(PINNED_NOW_ISO);

export const CANARY_KEYS = {
    airnow: 'QA0AIRNOW0CANARY0KEY0c3f1a9e27b54',
    openaq: 'QA0OPENAQ0CANARY0KEY0e8d2b6f41a07',
};

export const LOCATIONS = {
    seattle: {lat: 47.6062, lon: -122.3321, inNorthAmericaBbox: true},
    washington_dc: {lat: 38.8951, lon: -77.0364, inNorthAmericaBbox: true},
    rural_montana: {lat: 47.0527, lon: -109.6333, inNorthAmericaBbox: true},
    berlin: {lat: 52.520008, lon: 13.404954, inNorthAmericaBbox: false},
    bengaluru_default: {lat: 12.9716, lon: 77.5946, inNorthAmericaBbox: false},
    sydney: {lat: -33.8688, lon: 151.2093, inNorthAmericaBbox: false},
};

/* -- AirNow fixtures --------------------------------------------------- */

export const AN_SEA_2P = [
    {
        DateObserved: '2026-11-27 ',
        HourObserved: 13,
        LocalTimeZone: 'PST',
        ReportingArea: 'Seattle-Bellevue-Kent Valley',
        StateCode: 'WA',
        Latitude: 47.562,
        Longitude: -122.3405,
        ParameterName: 'O3',
        AQI: 31,
        Category: {Number: 1, Name: 'Good'},
    },
    {
        DateObserved: '2026-11-27 ',
        HourObserved: 13,
        LocalTimeZone: 'PST',
        ReportingArea: 'Seattle-Bellevue-Kent Valley',
        StateCode: 'WA',
        Latitude: 47.562,
        Longitude: -122.3405,
        ParameterName: 'PM2.5',
        AQI: 42,
        Category: {Number: 1, Name: 'Good'},
    },
];

export const AN_3P_MIXED = [
    {
        DateObserved: '2026-11-27 ',
        HourObserved: 13,
        LocalTimeZone: 'PST',
        ReportingArea: 'Spokane',
        StateCode: 'WA',
        Latitude: 47.66,
        Longitude: -117.43,
        ParameterName: 'O3',
        AQI: 87,
        Category: {Number: 2, Name: 'Moderate'},
    },
    {
        DateObserved: '2026-11-27 ',
        HourObserved: 13,
        LocalTimeZone: 'PST',
        ReportingArea: 'Spokane',
        StateCode: 'WA',
        Latitude: 47.66,
        Longitude: -117.43,
        ParameterName: 'PM2.5',
        AQI: 152,
        Category: {Number: 4, Name: 'Unhealthy'},
    },
    {
        DateObserved: '2026-11-27 ',
        HourObserved: 13,
        LocalTimeZone: 'PST',
        ReportingArea: 'Spokane',
        StateCode: 'WA',
        Latitude: 47.66,
        Longitude: -117.43,
        ParameterName: 'PM10',
        AQI: -1,
        Category: {Number: 7, Name: 'Unavailable'},
    },
];

export const AN_ALL_MISSING = AN_SEA_2P.map(r => ({
    ...r,
    AQI: -1,
    Category: {Number: 7, Name: 'Unavailable'},
}));

export const AN_EMPTY = [];

export const AN_TIE = AN_SEA_2P.map(r => ({
    ...r,
    AQI: 75,
    Category: {Number: 2, Name: 'Moderate'},
}));

export const AN_STALE_5H = AN_SEA_2P.map(r => ({
    ...r,
    HourObserved: 9,
}));

export const AN_OLD_31H = AN_SEA_2P.map(r => ({
    ...r,
    DateObserved: '2026-11-26 ',
    HourObserved: 7,
}));

export const AN_BEYOND = AN_SEA_2P.map(r => (r.ParameterName === 'PM2.5'
    ? {...r, AQI: 512, Category: {Number: 6, Name: 'Hazardous'}}
    : {...r}));

export const AN_XML_ERR = '<WebServiceError><Message>Invalid API key</Message></WebServiceError>';

/* -- OpenAQ v3 fixtures ------------------------------------------------ */

export const OQ_LOC_BERLIN = {
    meta: {name: 'openaq-api', page: 1, limit: 20, found: 6},
    results: [
        {
            id: 1001,
            name: 'Berlin Decommissioned',
            isMobile: false,
            isMonitor: true,
            distance: 300.0,
            provider: {id: 70, name: 'EEA'},
            licenses: [{id: 41, name: 'CC BY 4.0'}],
            coordinates: {latitude: 52.5215, longitude: 13.4081},
            datetimeLast: {
                utc: '2026-08-01T10:00:00Z',
                local: '2026-08-01T12:00:00+02:00',
            },
            sensors: [
                {
                    id: 8001,
                    name: 'pm25 \u00b5g/m\u00b3',
                    parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                },
            ],
        },
        {
            id: 1002,
            name: 'Mobile Van 7',
            isMobile: true,
            isMonitor: false,
            distance: 500.0,
            provider: {id: 99, name: 'Community'},
            licenses: [],
            coordinates: {latitude: 52.523, longitude: 13.41},
            datetimeLast: {
                utc: '2026-11-27T21:40:00Z',
                local: '2026-11-27T22:40:00+01:00',
            },
            sensors: [
                {
                    id: 8101,
                    name: 'pm25 \u00b5g/m\u00b3',
                    parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                },
            ],
        },
        {
            id: 1003,
            name: 'Community Sensor Kreuzberg',
            isMobile: false,
            isMonitor: false,
            distance: 1200.0,
            provider: {id: 99, name: 'Community'},
            licenses: [],
            coordinates: {latitude: 52.51, longitude: 13.41},
            datetimeLast: {
                utc: '2026-11-27T21:50:00Z',
                local: '2026-11-27T22:50:00+01:00',
            },
            sensors: [
                {
                    id: 8201,
                    name: 'pm25 \u00b5g/m\u00b3',
                    parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                },
            ],
        },
        {
            id: 1004,
            name: 'Berlin Mitte (Br\u00fcckenstra\u00dfe)',
            isMobile: false,
            isMonitor: true,
            distance: 4800.0,
            provider: {id: 70, name: 'EEA Germany'},
            licenses: [{id: 41, name: 'CC BY 4.0'}],
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            datetimeLast: {
                utc: '2026-11-27T21:00:00Z',
                local: '2026-11-27T22:00:00+01:00',
            },
            sensors: [
                {
                    id: 9001,
                    name: 'pm25 \u00b5g/m\u00b3',
                    parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                },
                {
                    id: 9002,
                    name: 'pm10 \u00b5g/m\u00b3',
                    parameter: {id: 1, name: 'pm10', units: '\u00b5g/m\u00b3', displayName: 'PM10'},
                },
                {
                    id: 9003,
                    name: 'no2 \u00b5g/m\u00b3',
                    parameter: {id: 5, name: 'no2', units: '\u00b5g/m\u00b3', displayName: 'NO\u2082 mass'},
                },
                {
                    id: 9004,
                    name: 'o3 \u00b5g/m\u00b3',
                    parameter: {id: 3, name: 'o3', units: '\u00b5g/m\u00b3', displayName: 'O\u2083 mass'},
                },
                {
                    id: 9005,
                    name: 'temperature c',
                    parameter: {id: 100, name: 'temperature', units: 'c', displayName: 'Temperature (C)'},
                },
            ],
        },
        {
            id: 1005,
            name: 'Weather Mast Tempelhof',
            isMobile: false,
            isMonitor: true,
            distance: 100.0,
            provider: {id: 70, name: 'EEA Germany'},
            licenses: [{id: 41, name: 'CC BY 4.0'}],
            coordinates: {latitude: 52.52, longitude: 13.406},
            datetimeLast: {
                utc: '2026-11-27T21:55:00Z',
                local: '2026-11-27T22:55:00+01:00',
            },
            sensors: [
                {
                    id: 8301,
                    name: 'temperature c',
                    parameter: {id: 100, name: 'temperature', units: 'c', displayName: 'Temperature (C)'},
                },
                {
                    id: 8302,
                    name: 'relativehumidity %',
                    parameter: {id: 98, name: 'relativehumidity', units: '%', displayName: 'RH'},
                },
            ],
        },
        {
            id: 1006,
            name: 'Berlin Neuk\u00f6lln',
            isMobile: false,
            isMonitor: true,
            distance: 7000.0,
            provider: {id: 70, name: 'EEA Germany'},
            licenses: [{id: 41, name: 'CC BY 4.0'}],
            coordinates: {latitude: 52.489, longitude: 13.431},
            datetimeLast: {
                utc: '2026-11-27T21:00:00Z',
                local: '2026-11-27T22:00:00+01:00',
            },
            sensors: [
                {
                    id: 8401,
                    name: 'pm25 \u00b5g/m\u00b3',
                    parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                },
            ],
        },
    ],
};

export const OQ_LATEST_1004 = {
    meta: {found: 5},
    results: [
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 21.4,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9001,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 38.0,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9002,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 40.0,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9003,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 100.0,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9004,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 8.2,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9005,
            locationsId: 1004,
        },
    ],
};

export const OQ_LATEST_1004_DEAD = {
    meta: {found: 4},
    results: [
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: -999,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9001,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-24T21:00:00Z', local: '2026-11-24T22:00:00+01:00'},
            value: 38.0,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9002,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: null,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9003,
            locationsId: 1004,
        },
        {
            datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T22:00:00+01:00'},
            value: 8.2,
            coordinates: {latitude: 52.5136, longitude: 13.4188},
            sensorsId: 9005,
            locationsId: 1004,
        },
    ],
};

export const OQ_LATEST_1003 = {
    meta: {found: 1},
    results: [
        {
            datetime: {utc: '2026-11-27T21:50:00Z', local: '2026-11-27T22:50:00+01:00'},
            value: 46.5,
            coordinates: {latitude: 52.51, longitude: 13.41},
            sensorsId: 8201,
            locationsId: 1003,
        },
    ],
};

export const OQ_US = {
    locations: {
        meta: {name: 'openaq-api', page: 1, limit: 20, found: 1},
        results: [
            {
                id: 2178,
                name: 'McMillan Reservoir',
                isMobile: false,
                isMonitor: true,
                distance: 2100.0,
                provider: {id: 1, name: 'AirNow'},
                licenses: [{id: 1, name: 'US Public Domain'}],
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                datetimeLast: {
                    utc: '2026-11-27T21:00:00Z',
                    local: '2026-11-27T16:00:00-05:00',
                },
                sensors: [
                    {
                        id: 3920,
                        name: 'pm25 \u00b5g/m\u00b3',
                        parameter: {id: 2, name: 'pm25', units: '\u00b5g/m\u00b3', displayName: 'PM2.5'},
                    },
                    {
                        id: 3919,
                        name: 'o3 ppm',
                        parameter: {id: 10, name: 'o3', units: 'ppm', displayName: 'O3'},
                    },
                    {
                        id: 3916,
                        name: 'no2 ppm',
                        parameter: {id: 7, name: 'no2', units: 'ppm', displayName: 'NO2'},
                    },
                    {
                        id: 3917,
                        name: 'co ppm',
                        parameter: {id: 8, name: 'co', units: 'ppm', displayName: 'CO'},
                    },
                    {
                        id: 3918,
                        name: 'so2 ppm',
                        parameter: {id: 9, name: 'so2', units: 'ppm', displayName: 'SO2'},
                    },
                ],
            },
        ],
    },
    latest: {
        meta: {found: 5},
        results: [
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T16:00:00-05:00'},
                value: 4.4,
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                sensorsId: 3920,
                locationsId: 2178,
            },
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T16:00:00-05:00'},
                value: 0.031,
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                sensorsId: 3919,
                locationsId: 2178,
            },
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T16:00:00-05:00'},
                value: 0.0023,
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                sensorsId: 3916,
                locationsId: 2178,
            },
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T16:00:00-05:00'},
                value: 0.3,
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                sensorsId: 3917,
                locationsId: 2178,
            },
            {
                datetime: {utc: '2026-11-27T21:00:00Z', local: '2026-11-27T16:00:00-05:00'},
                value: 0.001,
                coordinates: {latitude: 38.9218, longitude: -77.0132},
                sensorsId: 3918,
                locationsId: 2178,
            },
        ],
    },
};

export const OQ_EMPTY = {
    meta: {found: 0},
    results: [],
};

export const OQ_429 = {
    status: 429,
    headers: {
        'x-ratelimit-limit': '60',
        'x-ratelimit-used': '60',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '120',
    },
    body: {detail: 'Too many requests'},
};

export const OQ_401 = {
    status: 401,
    body: {detail: 'Valid API key is missing'},
};

export const OQ_422 = {
    status: 422,
    body: {
        detail: [
            {loc: ['query', 'radius'], msg: 'Input should be less than or equal to 25000'},
        ],
    },
};

export const FIXTURES = {
    'AN-SEA-2P': AN_SEA_2P,
    'AN-3P-MIXED': AN_3P_MIXED,
    'AN-ALL-MISSING': AN_ALL_MISSING,
    'AN-EMPTY': AN_EMPTY,
    'AN-TIE': AN_TIE,
    'AN-STALE-5H': AN_STALE_5H,
    'AN-OLD-31H': AN_OLD_31H,
    'AN-BEYOND': AN_BEYOND,
    'AN-XML-ERR': AN_XML_ERR,
    'OQ-LOC-BERLIN': OQ_LOC_BERLIN,
    'OQ-LATEST-1004': OQ_LATEST_1004,
    'OQ-LATEST-1004-DEAD': OQ_LATEST_1004_DEAD,
    'OQ-LATEST-1003': OQ_LATEST_1003,
    'OQ-US': OQ_US,
    'OQ-EMPTY': OQ_EMPTY,
};
