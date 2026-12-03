// main.js — entry point. Launch with:  gjs -m src/main.js
import { mark } from './startup.js';
import { WeatherGlassApp } from './application.js';

mark('process-start');

const app = new WeatherGlassApp();
app.run(null);
