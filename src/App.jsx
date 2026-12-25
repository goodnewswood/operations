import React, { useState, useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import jsQR from "jsqr";
import { jsPDF } from "jspdf";
import QRCodeLib from "qrcode";
import { linePaintColor, linePaintNeed, paintStatus, paintNeeds, lowStock } from "./stock.js";
import { useAuth } from "./components/AuthGate.jsx";
import { DeliveryView } from "./DeliveryPage.jsx";
import { UnitTruck } from "./UnitTruck.jsx";
import { CustomerView } from "./CustomerPage.jsx";
import { canHavePortal, customerView, newPortalToken, portalUrl } from "./customerPortal.js";
import { CARRIERS, carrierLabel, trackingLink, truckLbs, deliveryLoad, lbsPerSFFor, standardBoardsPerUnit, isDropShip, isOneTimeCustomer, isBlindShip, shipToLines, shipToName, validToken, newDeliveryToken, deliveryUrl, deliveryView, etaMessage } from "./delivery.js";
import { isShopifyWorkOrder, shopifyTrackingKey } from "./shopifySync.js";
import {
  Plus, Trash2, ChevronLeft, ChevronUp, ChevronDown, Users, Package, LayoutGrid, Scissors,
  Boxes, MapPin, AlertTriangle, Check, Clock, CircleDot, User, Copy,
  Ruler, Palette, StickyNote, ClipboardList, Truck, Car, RefreshCw,
  Play, Pause, Square, Timer, CalendarDays, Tag, QrCode, Printer,
  FileText, X, Search, Pencil, Star, Settings, Menu, ExternalLink,
  Archive, RotateCcw, GripVertical, Mail, Camera, ChevronRight, ListChecks, ShoppingCart, Wrench, BookOpen,
  LogOut, Shield
} from "lucide-react";

/* ============================================================
   GNWS OPS — SHARED TEAM OPERATIONS SYSTEM
   Employee-facing. No dollar amounts anywhere, with one exception Ero
   asked for: the Walk-in Prices tab, so the crew can quote a random
   customer at the yard without calling him.
   Shares data (customers, catalog, inventory, work orders, sorting,
   time log) with the Quote & Pricing Studio via shared persistent storage.

   UNIT MODEL:
   - A "board" is the raw incoming unit (e.g. a 1x8x5 board).
   - A "plank" is what a board becomes after milling — the finished-goods
     unit (e.g. TH-545-NAT). Boards don't have one universal plank ratio;
     the ratio lives on the OUTPUT sku (planksPerBoard), since a single
     1x8x5 board might yield 2 TH-545-NAT planks, while a different raw
     size might yield only 1 plank of some other profile.
   - SF is derived FROM planks (sfPerPlank on the finished sku), not the
     other way around — invoices/quotes think in SF, the floor thinks in
     boards or planks, and this file converts between all three wherever
     a quantity appears.
   ============================================================ */

const C = {
  ink: "#221D19",
  paper: "#F6F3EC",
  panel: "#FFFFFF",
  redwood: "#7E2F21",
  redwoodDark: "#5E2317",
  kraft: "#E4DCCB",
  kraftDark: "#C9BDA3",
  moss: "#4A5D3A",
  mossLight: "#A9C48F",
  faint: "#8A8172",
  warn: "#A65D21",
  gold: "#B8862B",
};

const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";

// Sales-side sister app — same Supabase data, adds quotes and converts
// them to/from work orders here. See KEY.quotes-less note: Ops itself
// only ever reads wo.quoteId (set by GNWS Office), never writes it.
const OFFICE_URL = "https://gnws-office.vercel.app";

// Where a "Reorder" purchase request from the dashboard gets sent. It opens
// a pre-filled email in whatever mail app the device has, so nothing here
// needs an account or an API key to keep working.
const REORDER_EMAIL = "erogorski@gmail.com";

/* ---------------- Shared storage keys ---------------- */
const KEY = {
  customers: "gnws-shared-customers-v1",
  products: "gnws-shared-products-v1",
  workOrders: "gnws-shared-workorders-v1",
  sortLog: "gnws-shared-sortlog-v1",
  team: "gnws-shared-team-v1",
  timeLog: "gnws-shared-timelog-v1",
  suppliers: "gnws-shared-suppliers-v1",
  purchaseOrders: "gnws-shared-pos-v1",
  units: "gnws-shared-units-v1",
  goals: "gnws-shared-goals-v1",
  invLog: "gnws-shared-invlog-v1",
  woHistory: "gnws-shared-wohistory-v1",
  schedule: "gnws-shared-schedule-v1",
  tasks: "gnws-shared-tasks-v1",
  runs: "gnws-shared-runs-v1",
  haul: "gnws-shared-haul-v1", // Trucks & dumps: what we owe Ero and Buck
  equipment: "gnws-shared-equipment-v1", // Vehicles & equipment: each one, its service log, problems and schedule
  sops: "gnws-shared-sops-v1", // SOPs: sections and the procedures in them
  drives: "gnws-shared-drives-v1", // Driving for work: miles and hours we pay people back for
  reorders: "gnws-shared-reorders-v1", // Asks from the red reorder cards: open, ordered, received
  // GNWS Office owns these. Ops loads them only so a work order edit can
  // carry its dates and customer up to them (see carryWorkOrderUp).
  quotes: "gnws-shared-quotes-v1",
  salesOrders: "gnws-shared-salesorders-v1",
};

/* The details a work order has to agree with its sales order and quote on.
   GNWS Office carries edits to these down from a quote or sales order; a
   work order edit here carries them back up, so the office never invoices
   or reprints a quote off a date the floor already moved. Money, lines and
   notes never travel: this app holds no prices, and each record's notes
   are written for a different reader. Same list as in Office. */
const SHARED_ORDER_FIELDS = ["customerId", "brand", "readyByDate", "shipDate", "shipVia", "dropShip", "shipTo", "customerPO"];

// The shared details one work order edit changed, or null if none did.
function upstreamPatch(before, after) {
  const patch = {};
  for (const k of SHARED_ORDER_FIELDS) {
    if (after && k in after && JSON.stringify(before?.[k] ?? "") !== JSON.stringify(after[k] ?? "")) patch[k] = after[k];
  }
  return Object.keys(patch).length ? patch : null;
}

// Carries a work order edit up to its sales order and quote, but only when
// it's that sales order's one work order. Where a sales order feeds several
// (one per drop ship destination), each shipment can have its own date and
// address, and changing one mustn't rewrite the sales order they share.
function carryWorkOrderUp(before, after, { workOrders, salesOrders, setSalesOrders, setQuotes }) {
  const patch = upstreamPatch(before, after);
  if (!patch) return;
  const so = after.salesOrderId ? salesOrders.find((s) => s.id === after.salesOrderId) : null;
  if (so && workOrders.filter((w) => w.id === so.workOrderId || w.salesOrderId === so.id).length > 1) return;
  if (so) setSalesOrders((list) => list.map((s) => (s.id === so.id ? { ...s, ...patch } : s)));
  const quoteId = after.quoteId || so?.quoteId;
  if (quoteId) setQuotes((list) => list.map((q) => (q.id === quoteId ? { ...q, ...patch } : q)));
}

/* ---------------- Seed data ---------------- */

const SEED_TEAM = ["Ero", "Leo", "Matt", "Will", "Daniel H"];

const SEED_CUSTOMERS = [
  {
    id: "c1", company: "InStone Distribution", contact: "Dustin Wilson",
    address: "15006 135 Ave", city: "Edmonton", state: "AB", zip: "T5V 1R9", country: "Canada",
    phone: "(780) 265-2096", email: "dustin@instoneproducts.ca",
    flags: "ISPM-15 certified pallets required",
    spec: { minSize: "", maxSize: "", paintTolerance: "No paint on either side", knotTolerance: "", notes: "" },
  },
  {
    id: "c2", company: "Huasna Wood", contact: "Jethro Brigham",
    address: "791 Price St., #244", city: "Pismo Beach", state: "CA", zip: "93449", country: "USA",
    phone: "(805) 709-5140", email: "huasnabrand@gmail.com",
    flags: "Monthly buyer · painted stock preferred · price-sensitive",
    spec: { minSize: "", maxSize: "", paintTolerance: "One side painted OK", knotTolerance: "", notes: "" },
  },
  {
    id: "c3", company: "True American Grain", contact: "",
    address: "27324 Camino Capistrano #160", city: "Laguna Niguel", state: "CA", zip: "92677", country: "USA",
    phone: "", email: "sheryl@trueamericangrain.com",
    flags: "Abbreviate TAG",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c4", company: "Yuki-San (Import)", contact: "Yuki",
    address: "", city: "", state: "", zip: "", country: "Japan",
    phone: "", email: "",
    flags: "Sequoia T&G line · metric spec sheets",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "Confirm metric conversion on spec sheets" },
  },
  {
    id: "c5", company: "Dillon — Restaurant Design", contact: "Dillon",
    address: "930 Roseberry Dr.", city: "Las Vegas", state: "NV", zip: "89138", country: "USA",
    phone: "(702) 423-3635", email: "dillonbtennis@gmail.com",
    flags: "Specialty / custom projects",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  // Everything below was imported from the QuickBooks Online customer
  // export (July 2026). No dollar amounts (open balances) were carried
  // over — this is contact/address info only.
  {
    id: "c6", company: "Advanced Facility Solutions", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(408) 490-0914", email: "armando@advancedrestor.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c7", company: "Alibi Interiors", contact: "",
    address: "802 Estates Drive, #102", city: "Aptos", state: "CA", zip: "95003", country: "USA",
    phone: "(831) 331-1203", email: "thealibi@live.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c8", company: "All American Reclaim", contact: "",
    address: "990 W Northwest Hwy", city: "Lake Barrington", state: "IL", zip: "60010", country: "USA",
    phone: "(224) 209-8283", email: "allamericanreclaim@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c9", company: "All Wood Salvage", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(530) 386-2926", email: "bob@allwoodsalvage.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c10", company: "Anthology Woods", contact: "",
    address: "4611 Table Rock Rd.", city: "Central Point", state: "OR", zip: "97502", country: "USA",
    phone: "(541) 890-4848", email: "rob@anthologywoods.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c11", company: "Anthony BBD West", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(408) 430-6801", email: "anthony@bbdwest.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c12", company: "Axis Planning, Inc.", contact: "",
    address: "1112 W Pender St. Ste. 415", city: "Vancouver", state: "BC", zip: "V6E 2S1", country: "Canada",
    phone: "(778) 558-9271", email: "office@axisplan.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c13", company: "Blumer & Stanton, Inc", contact: "",
    address: "5112 Georgia Avenue", city: "West Palm Beach", state: "Florida", zip: "33405", country: "USA",
    phone: "(561) 585-2525", email: "marcille@blumerandstanton.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c14", company: "Cabmat Design Build", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(310) 845-5867", email: "pedroc@cabmatdesignbuild.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c15", company: "California Lumber Company", contact: "",
    address: "2945 LINCOLN RD", city: "LAS VEGAS", state: "NV", zip: "89115", country: "USA",
    phone: "(925) 849-2353", email: "darren@onboard.green",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c16", company: "Carlson Construction", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "408-219-6377", email: "alicia.westonmiles@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c17", company: "The Reclaimed Lumber Co.", contact: "Chad Jackson",
    address: "19 Trianna St", city: "Belmont", state: "NY", zip: "14813", country: "USA",
    phone: "(716) 378-4297", email: "cjackson8436@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c18", company: "Ciarra Construction", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(408) 640-1675", email: "aj@ciarra.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c19", company: "Classic Millwork & Products, Inc.", contact: "",
    address: "275 Rio West Drive", city: "El Paso", state: "TX", zip: "79932", country: "USA",
    phone: "(915) 833-9922", email: "purchasing@cmpelpaso.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c20", company: "Mom's Garage", contact: "Cody Springer",
    address: "21544 Newland St", city: "Huntington Beach", state: "CA", zip: "92646", country: "USA",
    phone: "(714) 470-0067", email: "momsgaragewoodworking@yahoo.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c21", company: "Darrel Varni Electric, Inc.", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(831) 761-2288", email: "info@dve-inc.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c22", company: "Delta Millworks", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(512) 385-1812", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c23", company: "Spiral Process", contact: "Dmitry Vulfovich",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(408) 472-2994", email: "dmitry@spiralprocess.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c24", company: "Duenas", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "jduenas625@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c25", company: "E&K Vintage Wood", contact: "",
    address: "1308 W El Segundo Blvd", city: "Gardena", state: "CA", zip: "90247", country: "USA",
    phone: "(310) 306-6900", email: "eric@eandkwood.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c26", company: "EARTHCARE GROUP, LLC", contact: "EARTHCARE GROUP LLC",
    address: "27091 State Highway 49", city: "Nevada City", state: "CA", zip: "95959-8994", country: "USA",
    phone: "+16304843242", email: "theearthcaregroup@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c27", company: "Etsy Inc. (Sales/Refunds)", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c28", company: "Evergreen Supply -", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "sven@evergreensupplyonline.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c29", company: "Far West Forest Products", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c30", company: "FUNCTIONAL LIFESTYLES, LLC", contact: "Functional Lifestyles LLC",
    address: "707 High St", city: "Palo Alto", state: "CA", zip: "94301", country: "USA",
    phone: "+14088436822", email: "corey@functional-lifestyles.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c31", company: "Garage Doors, Inc.", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(800) 223-9795", email: "don@garagedoorsinc.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c32", company: "Gordon Prill", contact: "",
    address: "310 E Caribbean Dr", city: "Sunnyvale", state: "CA", zip: "94089", country: "USA",
    phone: "(949) 244-6147", email: "alyon@gordonprill.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c33", company: "Guy Bennallack", contact: "",
    address: "4515 Copper Sage St #100", city: "Las Vegas", state: "NV", zip: "89115", country: "USA",
    phone: "(702) 234-9233", email: "guy@trclv.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c34", company: "Hannah Huntley", contact: "",
    address: "13688 Magnolia Rd.", city: "Grass Valley", state: "CA", zip: "95949", country: "USA",
    phone: "(530) 798-1070", email: "Blissfulacres3@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c35", company: "Heritage Salvage", contact: "",
    address: "1473 Petaluma Blvd. South", city: "Petaluma", state: "CA", zip: "94952", country: "USA",
    phone: "(707) 762-6277", email: "bug@heritagesalvage.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c36", company: "Hidden Villa", contact: "",
    address: "26870 Moody Rd", city: "Los Altos Hills", state: "CA", zip: "94022", country: "USA",
    phone: "(650) 949-8650", email: "hjensen@hiddenvilla.org",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c37", company: "Hock Furniture", contact: "",
    address: "5940 Park Hill Rd", city: "Santa Margarita", state: "CA", zip: "93453", country: "USA",
    phone: "(805) 709-0729", email: "hockfurniture@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c38", company: "In Person Sale", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "gorski.e@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c39", company: "Jackel Enterprises", contact: "",
    address: "801 Ohlone Pkwy", city: "Watsonville", state: "CA", zip: "95076", country: "USA",
    phone: "(831) 768-3881", email: "steve@jackelenterprises.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c40", company: "Jacob Gorski", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c41", company: "Jacob Kornbluth", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(510) 390-6476", email: "jacob@jacobkornbluth.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c42", company: "Jake Gorski", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "+1 847-668-1468", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c43", company: "James Riley", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c44", company: "Javier Contreras", contact: "",
    address: "6301 63rd St", city: "Sacramento", state: "CA", zip: "95824", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c45", company: "Jed Linsley", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "Linsleyjed@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c46", company: "Jim", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c47", company: "My Southern Vintage", contact: "John Allgeier II",
    address: "925 Hobbs Lane", city: "Fisherville", state: "Kentucky", zip: "40023", country: "USA",
    phone: "", email: "john@mysouthernvintage.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c48", company: "John Avilla", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c49", company: "John Muir Charter Schools", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(858) 451-4008", email: "mayfield.dana@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c50", company: "Johnny Smith", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "smith@johnnyaceii.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c51", company: "Jon Welch", contact: "",
    address: "", city: "Concord", state: "CA", zip: "", country: "USA",
    phone: "", email: "johng63@me.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c52", company: "Growing Healthy Kids", contact: "Jorge Espenosa",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "jorge@ghkids.org",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c53", company: "Joshua Daniel", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c54", company: "JP Digital", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "amanda@jpdigital.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c55", company: "Kaena at The Ranch", contact: "",
    address: "800 E Hwy 246", city: "Buellton", state: "CA", zip: "93463", country: "USA",
    phone: "(805) 245-9137", email: "aaron@coastsb.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c56", company: "Terra Nova", contact: "Ken Foster",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "jillian@terranovalandscaping.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c57", company: "Kerry Hughes", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c58", company: "Kita Glass", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(831) 239-1531", email: "kglass2080@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c59", company: "Kitchen Gallery, Inc", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "+1 310-866-3936", email: "goodnewswood@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c60", company: "L Brackley", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c61", company: "Lisa Runde", contact: "",
    address: "940 Plaza Cr", city: "San Jose", state: "CA", zip: "95125", country: "USA",
    phone: "(408) 832-4494", email: "lrunde@mac.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c62", company: "Martin Reed", contact: "",
    address: "", city: "SEbastopol", state: "CA", zip: "95472", country: "USA",
    phone: "(415) 797-7704", email: "martinlreed@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c63", company: "Martin Webb", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "martinwebbart@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c64", company: "Bradshaw Construction", contact: "Mat Bradshaw",
    address: "30 Malavear Ct., Pacifica CA", city: "", state: "", zip: "", country: "USA",
    phone: "(650) 438-7339", email: "mat@bradshaw-gc.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c65", company: "Melissa Kreisa", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c66", company: "Messer Construction Co.", contact: "",
    address: "11001 Plantside Drive", city: "Louisville", state: "KY", zip: "40299", country: "USA",
    phone: "(502) 261-9775", email: "LRebholz@messer.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c67", company: "Meza Fence", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c68", company: "Midland Cabinet Company", contact: "",
    address: "719 Industrial Rd", city: "San Carlos", state: "CA", zip: "94070", country: "USA",
    phone: "(650) 594-0890", email: "jeb@midlandcabinet.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c69", company: "Mike Comba", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(775) 741-5942", email: "retired067@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c70", company: "ProPatio", contact: "Mike Weber",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "Mweber@propatio.net",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c71", company: "Millwork Brothers", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(562) 287-8369", email: "kevin.c@millworkbrothers.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c72", company: "Nancy Kusner", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "nakusner@icloud.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c73", company: "Native Trails", contact: "",
    address: "5940 Park Hill Rd", city: "Santa Margarita", state: "CA", zip: "93453", country: "USA",
    phone: "(805) 709-0729", email: "hockfurniture@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c74", company: "Nevada City School of the Arts", contact: "",
    address: "13032 Bitney Springs Rd.", city: "Nevada City", state: "CA", zip: "95959", country: "USA",
    phone: "(818) 497-7261", email: "dre.maher@ncsota.org",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c75", company: "1301 Santa Ynez LLC", contact: "Noah Snyder",
    address: "1301 Santa Ynez Ave", city: "Los Osos", state: "CA", zip: "93402", country: "USA",
    phone: "", email: "noah@allenandcompany.llc",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c76", company: "O Industries", contact: "",
    address: "PO Box 779", city: "Dana Point", state: "CA", zip: "93677", country: "USA",
    phone: "(949) 292-7175", email: "billo@oindcorp.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c77", company: "Old Sol Lumber Co", contact: "",
    address: "441 S Robson Ave.", city: "Mesa", state: "AZ", zip: "85210", country: "USA",
    phone: "", email: "preston@oldsollumber.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c78", company: "Originate Natural Building Materials", contact: "",
    address: "948 N Main Ave", city: "Tucson", state: "AZ", zip: "95705", country: "USA",
    phone: "", email: "natasha@originatenbm.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c79", company: "Oxford Designs", contact: "",
    address: "2533C Mission Street", city: "Santa Cruz", state: "CA", zip: "95060", country: "USA",
    phone: "(310) 403-7270", email: "oxforddesignco@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c80", company: "PayPal", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c81", company: "Peterman Lumber", contact: "",
    address: "5625 Arville St. #C-D", city: "Las Vegas", state: "NV", zip: "89118", country: "USA",
    phone: "702-430-3433", email: "edg@petermanlumber.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c82", company: "Pioneer Millworks", contact: "",
    address: "2675 NE Orchard Ave", city: "McMinnville", state: "OR", zip: "97128", country: "USA",
    phone: "", email: "michele@pioneermillworks.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c83", company: "Plank And Mill", contact: "",
    address: "2737 E Latimer St.", city: "Tulsa", state: "OK", zip: "74110", country: "USA",
    phone: "888-502-8212", email: "cassie@plankandmill.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c84", company: "Point North Builders", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(831) 706-6116", email: "brance@pointnorthbuilders.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c85", company: "Primal Steakhouse", contact: "",
    address: "5625 S Hwy 121, Ste 100", city: "The Colony", state: "TX", zip: "75056", country: "USA",
    phone: "(360) 540-0160", email: "darrell@primalsteakhouse.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c86", company: "Purpose Millworks and Design", contact: "",
    address: "11125 Bondshire Dr", city: "Reno", state: "NV", zip: "89511", country: "USA",
    phone: "(714) 597-5497", email: "tim@purposemillworks.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c87", company: "3B Investors, Inc.", contact: "Rafael Bernal",
    address: "9659 Knollwood Ct", city: "Salinas", state: "CA", zip: "93907", country: "USA",
    phone: "(831) 444-5348", email: "rafael50bernal@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c88", company: "Reclaimed Beam and Board", contact: "",
    address: "1125 North Military Avenue, Green Bay, WI, 54303", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "Rebecca@beamandboard.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c89", company: "Reclaimed Lumber & Beams", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c90", company: "Reclaimed Lumber And Beams", contact: "",
    address: "1548 Morganton Blvd SW", city: "Lenoir", state: "NC", zip: "28645", country: "USA",
    phone: "(828) 460-0111", email: "daleballew@charter.net",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c91", company: "Reclaimed Lumber Products", contact: "",
    address: "3424 North Can Ada Road", city: "Nampa", state: "ID", zip: "83687", country: "USA",
    phone: "", email: "titus@reclaimedlumberproducts.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c92", company: "Reclaimed Redwood Fence Boards", contact: "",
    address: "3130 Camino Diablo", city: "Byron", state: "CA", zip: "94514", country: "USA",
    phone: "(925) 849-2353", email: "darren@californialumbercompany.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c93", company: "Reclaimed Secrets", contact: "",
    address: "2912 South Highland Drive, Unit G", city: "Las Vegas", state: "NV", zip: "89109", country: "USA",
    phone: "(702) 439-8592", email: "andrew@reclaimedsecrets.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c94", company: "Reclaimed Wood San Diego", contact: "",
    address: "3584 Hancock St", city: "San Diego", state: "CA", zip: "92110", country: "USA",
    phone: "(619) 618-0865", email: "cs@reclaimedwoodsandiego.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c95", company: "Reclaimed Wood Source", contact: "",
    address: "2745 E Slauson Ave.", city: "Huntington Park", state: "CA", zip: "90255", country: "USA",
    phone: "(310) 736-8982", email: "juan@reclaimedwoodsource.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c96", company: "Retail Sale", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c97", company: "Robin Caminiti", contact: "",
    address: "3425 Witt Rd", city: "Auburn", state: "CA", zip: "", country: "USA",
    phone: "(530) 613-5390", email: "robincaminiti@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c98", company: "Rogue Pacific", contact: "",
    address: "1187 W McAndrews Rd", city: "Medford", state: "OR", zip: "97501", country: "USA",
    phone: "(541) 773-3744", email: "derrick@roguepacific.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c99", company: "Ross Alan Reclaimed Lumber", contact: "Ross Alan",
    address: "5348 Vineland Avenue", city: "North Hollywood", state: "CA", zip: "91602", country: "USA",
    phone: "(818) 331-5166", email: "rossalanreclaimed@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c100", company: "Ross Alan Reclaimed", contact: "",
    address: "5348 Vineland Ave", city: "North Hollywood", state: "CA", zip: "91601", country: "USA",
    phone: "", email: "rossalanreclaimed@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c101", company: "Sandy", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "sandyrintoul@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c102", company: "Santa Cruz Permaculture", contact: "Santa  Cruz Permaculture",
    address: "343 Soquel Avenue Suite #185", city: "Santa Cruz", state: "CA", zip: "95062-2305", country: "USA",
    phone: "", email: "santacruzpermaculture@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c103", company: "Saratoga Springs", contact: "",
    address: "22801 Big Basin Way", city: "Saratoga", state: "CA", zip: "95070", country: "USA",
    phone: "(408) 502-8316", email: "eric@saratoga-springs.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c104", company: "Service Estimate", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c105", company: "Seth Kostek", contact: "",
    address: "2060 N Loop Rd", city: "Alameda", state: "CA", zip: "94502", country: "USA",
    phone: "", email: "seth@santaclarasystems.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c106", company: "SGH Construction", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c107", company: "Sigona's", contact: "",
    address: "2345 Middlefield Rd.", city: "Redwood City", state: "CA", zip: "94063", country: "USA",
    phone: "", email: "nava@sigonas.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c108", company: "State of California", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c109", company: "Stikwood", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(866) 266-8354", email: "katrina@stikwood.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c110", company: "Studio 2020", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(917) 239-6304", email: "ny2020ny@yahoo.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c111", company: "Telluride Natural Stone And Wood", contact: "",
    address: "1639 Deer Valley Rd", city: "Phoenix", state: "AZ", zip: "85024", country: "USA",
    phone: "", email: "accounting@telluridenaturalstone.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c112", company: "Test", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c113", company: "The Lumber Baron", contact: "",
    address: "500 Cleveland Ave", city: "Albany", state: "CA", zip: "94710", country: "USA",
    phone: "5105267224", email: "info@thelumberbaron.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c114", company: "The Vintage Wood Flooring Co.", contact: "",
    address: "2770 E Coronado St.", city: "Anaheim", state: "CA", zip: "92806", country: "USA",
    phone: "714-557-9655", email: "joe@vintagewoodfloors.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c115", company: "TQL Shippping", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c116", company: "Trestlewood", contact: "",
    address: "PO BOX 1050", city: "Pleasant Grove", state: "UT", zip: "84062", country: "USA",
    phone: "", email: "fred@trestlewood.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c117", company: "Trillium Lumber", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(503) 285-6947", email: "kent@trilliumlumber.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c118", company: "Triple Bar Stables", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "(831) 818-0073", email: "kenaverillconcrete@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c119", company: "Troy Svensson", contact: "",
    address: "1236 Clough Pike", city: "Batavia", state: "Ohio", zip: "45103", country: "USA",
    phone: "", email: "troysvensson@yahoo.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c120", company: "Unknown Customer", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c121", company: "Varun", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "varun/pemmaraju@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c122", company: "Viridian Reclaimed Wood", contact: "",
    address: "9111 SE McBrod Ave.", city: "Milwaukie", state: "OR", zip: "97222", country: "USA",
    phone: "(503) 468-3539", email: "ben@viridianwood.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c123", company: "Wabash Lumber Co.", contact: "",
    address: "1611 Schuyler Ave", city: "Lafayette", state: "IN", zip: "47904", country: "USA",
    phone: "(765) 314-3255", email: "aaron@wabashlumber.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c124", company: "Walk In Sale", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "z3stoli@yahoo.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c125", company: "WD Walls", contact: "",
    address: "PO Box 2222", city: "Lake Oswego", state: "OR", zip: "97035", country: "USA",
    phone: "(503) 522-8378", email: "pierce@wdwalls.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c126", company: "Wendy E Squire", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c127", company: "Western Reclaimed Timber Corp.", contact: "",
    address: "26324 River Road", city: "Maple Ridge", state: "British Colombia", zip: "V2W 1T9", country: "Canada",
    phone: "(604) 220-9249", email: "bruce@westernreclaimed.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c128", company: "Woodstock A.P.", contact: "",
    address: "5070 West Patrick Lane", city: "Las Vegas", state: "NV", zip: "89118", country: "USA",
    phone: "", email: "kevin@woodstockap.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
  {
    id: "c129", company: "Zeb", contact: "",
    address: "", city: "", state: "", zip: "", country: "USA",
    phone: "", email: "dearzeb@gmail.com",
    flags: "",
    spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" },
  },
];

const SEED_PRODUCTS = [
  { id: "p1", sku: "TH-545-NAT", name: "Natural Patina", kind: "sf", category: "wood", face: '4.75"', width: '5.09"', length: '45"', sfPerPlank: 1.59, planksPerBoard: 2, sourceBoardSku: "185-RAW", sfPerBox: 20, boxesPerPallet: 64, onHand: 0 },
  { id: "p6", sku: "5S3S-THIN", name: '5" S3S (Thin)', kind: "sf", category: "wood", face: '5.00"', width: '5.00"', length: '45"', sfPerPlank: 1.74, sfPerBox: 20, onHand: 0 },
  { id: "p7", sku: "7S3S", name: '7" S3S', kind: "sf", category: "wood", face: '7.00"', width: '7.00"', length: '45"', sfPerPlank: 2.19, sfPerBox: 40, onHand: 0 },
  { id: "p8", sku: "5SHIPLAP", name: '5" Shiplap', kind: "sf", category: "wood", face: '4.75"', width: '5.00"', length: '48"', sfPerPlank: 1.67, sfPerBox: 20, onHand: 0 },
  { id: "p9", sku: "7SHIPLAP", name: '7" Shiplap', kind: "sf", category: "wood", face: '6.75"', width: '7.00"', length: '48"', sfPerPlank: 2.25, sfPerBox: 40, onHand: 0 },
  { id: "p10", sku: "5SEQ-TG", name: '5" Sequoia T&G', kind: "sf", category: "wood", face: '4.75"', width: '5.00" (w/ T&G)', length: '48"', sfPerPlank: 1.67, sfPerBox: 20, onHand: 0 },
  { id: "p11", sku: "7SEQ-TG", name: '7" Sequoia T&G', kind: "sf", category: "wood", face: '6.75"', width: '7.00" (w/ T&G)', length: '48"', sfPerPlank: 2.25, sfPerBox: 40, onHand: 0 },
  { id: "p12", sku: "RAW-1x8x5-NP", name: "Raw Plank 1x8x5, Non-Painted", kind: "sf", category: "wood", face: '~7.5"', width: '~7.5"', length: '60"', onHand: 0 },
  { id: "p13", sku: "RAW-1x8x5-OSP", name: "Raw Plank 1x8x5, One-Side Painted", kind: "sf", category: "wood", face: '~7.5"', width: '~7.5"', length: '60"', onHand: 0 },
  // Raw + sorted board stock, generated per size code. A size code's middle
  // digit is the board width in inches — that's what sets boards-per-unit
  // (8" wide = 300/pallet, 6" wide = 400/pallet), per how these are stacked.
  // Raw stock is sized only (paint isn't known until it's sorted); sorted
  // stock splits into N (no paint) and P (one side painted).
  ...["165", "166", "185", "186"].flatMap((size) => {
    const width = size[1];
    const perUnit = width === "8" ? 300 : width === "6" ? 400 : undefined;
    const groupId = `grp-${size}`;
    return [
      { id: `raw-${size}`, sku: `${size}-RAW`, name: `${size} Raw Incoming (Unsorted)`, kind: "board", category: "wood", groupId, role: "raw", onHand: 0 },
      { id: `n-${size}`, sku: `${size}N`, name: `${size}, No Paint (Sorted, unmilled)`, kind: "board", category: "wood", groupId, role: "sortedN", boardsPerUnit: perUnit, onHand: 0 },
      { id: `p-${size}`, sku: `${size}P`, name: `${size}, One Side Painted (Sorted, unmilled)`, kind: "board", category: "wood", groupId, role: "sortedP", boardsPerUnit: perUnit, onHand: 0 },
    ];
  }),
  { id: "p5", sku: "MILL-STOCK", name: "Mill Stock (Slush Inventory)", kind: "board", category: "wood", role: "millStock", unitLabel: "board", onHand: 0 },
  // Paint — tracked in gallons, not bucket counts. Converted from the old
  // bucket-count records assuming 5-gallon pails (double check against
  // actual container size and correct if that assumption is off).
  // sfPerGallon follows the ~250 sf/gallon coverage rate already in use.
  { id: "gs1", sku: "GS-TABUNOKI", name: "Graphene Stone — Tabunoki", kind: "each", category: "paint", sfPerGallon: 250, onHand: 15 },
  { id: "gs2", sku: "GS-CARAMEL", name: "Graphene Stone — Caramel Corn", kind: "each", category: "paint", sfPerGallon: 250, onHand: 15 },
  { id: "gs3", sku: "GS-GRIZZLE", name: "Graphene Stone — Grizzle Gray", kind: "each", category: "paint", sfPerGallon: 250, onHand: 10 },
  { id: "gs4", sku: "GS-FIRED", name: "Graphene Stone — Fired Brick", kind: "each", category: "paint", sfPerGallon: 250, onHand: 5 },
  { id: "gs5", sku: "GS-BLACK", name: "Graphene Stone — Black", kind: "each", category: "paint", sfPerGallon: 250, onHand: 10 },
  { id: "gs6", sku: "GS-WHITE", name: "Graphene Stone — White", kind: "each", category: "paint", sfPerGallon: 250, onHand: 5 },
  { id: "gs7", sku: "GS-SILKEN", name: "Graphene Stone — Silken Peacock White", kind: "each", category: "paint", sfPerGallon: 250, onHand: 5 },
];

// Vendor records, transcribed from the Wood Vendor Master List spreadsheet
// (July 2026). Per-size pricing is $/board and reflects rates noted at
// transcription time — check against the vendor before relying on it for
// a new PO. priceNotes carries anything that didn't cleanly split into the
// four size columns (delivery fees, bundle pricing, etc).
const SEED_VENDORS = [
  { id: "v01", name: "Agustin Decena-Rivera", altName: "Agustin Decena-Rivera", code: "AGUS", contact: "Agustin Decena", phone: "C: 408 561 0426", email: "", address: "", city: "", hidden: false, accountOwner: "Other", crews: "", has1099: true, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v02", name: "Alliance Fence Co", altName: "Gonzalo Rendon", code: "ALLF", contact: "Gonzalo Rendon", phone: "C: 408 835 7910", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: true, payMethod: "", notes: "", pricing: { "165": 0.5, "185": 0.5, "186": 0.5, fourFt: 0.5 }, priceNotes: "$.50/bd" },
  { id: "v03", name: "AMM", altName: "", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "Reg = $1.40, Paint = $.72. Delivery = $100/load" },
  { id: "v04", name: "Pedro/Bay Area", altName: "Pedro", code: "BARE", contact: "Pedro", phone: "4086306488", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "Cash", notes: "", pricing: { "165": 0.5, "185": 0.5, "186": 1.0 }, priceNotes: "4', paint 1 side = $125/unit, 185/165 = $150/unit, 186 = $300/unit" },
  { id: "v05", name: "Bay Side Fence", altName: "", code: "", contact: "Luis", phone: "925 759 7261", email: "", address: "", city: "", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v06", name: "Borg", altName: "", code: "", contact: "Ruben", phone: "", email: "", address: "7699 Marathon Dr. Livermore CA", city: "Livermore", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "", pricing: { "165": 0.75, "185": 0.75, "186": 0.75 }, priceNotes: "" },
  { id: "v07", name: "California Fence", altName: "", code: "", contact: "Antonio", phone: "925 337 5117", email: "", address: "2110 Rheem Dr Suite A, Pleasanton CA 94566", city: "Pleasanton", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "", pricing: { "185": 0.95, "186": 1.25 }, priceNotes: "" },
  { id: "v08", name: "C&J Fence", altName: "Chris French", code: "CJFE", contact: "Cameron", phone: "925 382 2648", email: "cameron@candjfencing.com", address: "", city: "", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "Ops manager, worked with Borg. Can stack. Cameron cell 925 915 3786. Wants PO sent over. Plastic banding 300 boards. Indoor storage — maybe stock up before winter. Timeline ~2 weeks as of 5/12/26.", pricing: { "165": 0.5, "186": 0.75, "185": 0.75 }, priceNotes: "Paint all sizes = $.50" },
  { id: "v09", name: "Coastal Lumber/Companies", altName: "David Morosoli", code: "", contact: "David Morosoli", phone: "C: 805 668 7121", email: "davem@coastal-lumber.com", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v10", name: "Cuevas Fence", altName: "Cuevas Fence", code: "CUEV", contact: "Fidel", phone: "408 334 6152", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "Mail Check", notes: "", pricing: {}, priceNotes: "0.55" },
  { id: "v11", name: "Danny Nguyen", altName: "Danny Nguyen", code: "DANN", contact: "Danny", phone: "C: 408 476 9215", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v12", name: "FCR Fence and Deck", altName: "", code: "", contact: "Zaid", phone: "", email: "", address: "111 Aurthur Rd, Martinez", city: "Martinez", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "5/12/26: Zaid — 2x 186, 3x 185, 1x 166, 1x 165", pricing: {}, priceNotes: "185/186 = $1.50, 166/165 = $1.25" },
  { id: "v13", name: "Finesse", altName: "", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: { "165": 1.0, "166": 1.0, "185": 1.0 }, priceNotes: "" },
  { id: "v14", name: "Fremont Fence", altName: "", code: "", contact: "Matthew", phone: "", email: "", address: "8040 Wells Ave., Ste B, Newark, CA 94560", city: "Newark", hidden: false, accountOwner: "Leo", crews: "Dad/Owner = Henry", has1099: false, payMethod: "", notes: "Inventory: (13) 185", pricing: { "165": 0.5, "185": 1.0, "186": 1.0 }, priceNotes: "" },
  { id: "v15", name: "Galvan's Fence", altName: "Josh Galvan", code: "GALV", contact: "Josh", phone: "C: 408 568 0483", email: "", address: "Newark, CA 94560", city: "Newark", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v16", name: "Geronimo Cobian", altName: "Geronimo Cobian", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "?" },
  { id: "v17", name: "Gustavo Fence", altName: "Gustavo", code: "", contact: "Gustavo", phone: "408 605 0874", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "TBD" },
  { id: "v18", name: "Hennessey Fencing", altName: "Hennessey Fencing", code: "HENN", contact: "Ricardo", phone: "408 910 7558", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "", notes: "1x 185, 186, 2x 166", pricing: { "165": 1.0, "166": 1.0, "185": 1.25, "186": 1.75, paint: 0.75 }, priceNotes: "" },
  { id: "v19", name: "Jaime Fence", altName: "Jaime", code: "", contact: "Jaime", phone: "408 313 8276", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v20", name: "Javier Fence", altName: "Javier", code: "", contact: "Javier", phone: "408 420 3042", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v21", name: "Los Gatos Fence and Deck", altName: "Leo", code: "LGFD", contact: "Leo", phone: "C: 408 460 4909", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v22", name: "Meza's Fence", altName: "Juan Meza", code: "MEZA", contact: "Juan, Jesse, John", phone: "408 806 1932", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "Yes", has1099: false, payMethod: "Mail Check", notes: "", pricing: { "185": 0.75 }, priceNotes: "0.75" },
  { id: "v23", name: "Marquez Fence", altName: "", code: "", contact: "David", phone: "", email: "", address: "37888 Von Euw Common, Fremont, CA 94536", city: "Fremont", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "", notes: "", pricing: { "165": 1.0, "166": 1.0, "185": 1.0, "186": 1.0 }, priceNotes: "" },
  { id: "v24", name: "Newark Fence", altName: "", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v25", name: "Octavio", altName: "", code: "", contact: "", phone: "4082778345", email: "", address: "", city: "", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v26", name: "Obeth Fence", altName: "Obeth", code: "", contact: "Obeth", phone: "956 413 4785", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "0.5" },
  { id: "v27", name: "P & L Fence", altName: "P & L Fence", code: "PL", contact: "Alexis", phone: "408 794 9608", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v28", name: "Jesus", altName: "", code: "", contact: "Jesus", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "Jesus — will call back", pricing: {}, priceNotes: "" },
  { id: "v29", name: "Roberto Fence", altName: "Roberto", code: "", contact: "Roberto", phone: "408 250 3426", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v30", name: "San Jose Fence", altName: "Juan", code: "SJFE", contact: "Juan", phone: "C: 408 529 3167", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v31", name: "Silicon Valley Builder's Group", altName: "Willy", code: "WILL", contact: "Willy", phone: "650 996 1928", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v32", name: "SMJ Fence", altName: "SMJ Fence", code: "SMJ", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v33", name: "South Bay 5 Star Fence", altName: "Mike Ortiz", code: "SBAY", contact: "Mike Ortiz", phone: "408 771 5017", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v34", name: "Superbuilders", altName: "Superbuilders", code: "SB", contact: "Brian", phone: "408 784 5454", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "Mail Check", notes: "", pricing: { "186": 1.35 }, priceNotes: "" },
  { id: "v35", name: "Skyline", altName: "", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v36", name: "Straight Line Fence", altName: "", code: "", contact: "Oscar", phone: "", email: "", address: "", city: "", hidden: false, accountOwner: "Leo", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v37", name: "Sylvestre and Sons", altName: "Marina Meza", code: "SYLV", contact: "Karina", phone: "408 674 7207", email: "", address: "", city: "", hidden: false, accountOwner: "Michael", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" },
  { id: "v38", name: "The Fence Man", altName: "Don", code: "TFM", contact: "Mario", phone: "408 348 1995", email: "", address: "", city: "", hidden: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "5/12/26: Mario doesn't have space, will ask his guy if he wants to save em.", pricing: {}, priceNotes: "0" },
];

/* ---------------- Helpers ---------------- */

const uid = () => Math.random().toString(36).slice(2, 9);
// WO/PO/Quote numbers: "{prefix}-{year}-{dayOfYear}{seqInDay}" — e.g. the
// first work order on day 206 of 2026 is "WO-2026-2061", the second is
// "WO-2026-2062". Editable afterward — this only picks a starting value.
function nextNumber(records, prefix) {
  const now = new Date();
  const year = now.getFullYear();
  const dayOfYear = Math.floor((now - new Date(year, 0, 1)) / 86400000) + 1;
  const dayStr = String(dayOfYear).padStart(3, "0");
  // A number can carry text after it ("WO-2026-2571-550 Bds 186N"), and
  // those still use up their sequence digit. Matching only bare numbers
  // skipped them and handed the same number out twice.
  const re = new RegExp(`^${prefix}-${year}-${dayStr}(\\d+)(?:-.*)?$`);
  const maxSeq = records.reduce((max, r) => {
    const m = re.exec((r.number || "").trim());
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);
  return `${prefix}-${year}-${dayStr}${maxSeq + 1}`;
}
// Splits a WO number into its nextNumber() base and whatever's been
// appended after it, if anything.
const WO_NUMBER_BASE_RE = /^([A-Z]+-\d{4}-\d+)(-.*)?$/;
// The shorthand the crew already types into WO numbers by hand — "400SF-
// 187N" for one product, a summed total for several. Empty until at
// least one line has both a product and a quantity.
function productSuffix(lines, products) {
  // Square feet of product only: an installation line isn't SF of anything.
  const valid = (lines || []).filter((l) => (Number(l.qtySF) || 0) > 0 && !isService(products.find((p) => p.id === l.productId)));
  if (!valid.length) return "";
  const skuOf = (l) => (products.find((p) => p.id === l.productId)?.sku || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 14);
  if (valid.length === 1) {
    const qty = Math.round(Number(valid[0].qtySF) || 0);
    const sku = skuOf(valid[0]);
    return sku ? `${qty}SF-${sku}` : `${qty}SF`;
  }
  const totalSF = Math.round(valid.reduce((sum, l) => sum + (Number(l.qtySF) || 0), 0));
  const skus = [...new Set(valid.map(skuOf).filter(Boolean))];
  return skus.length === 1 ? `${totalSF}SF-${skus[0]}` : `${totalSF}SF`;
}

/* Species codes lead every wood SKU (Ero, Dec 14): RW- for redwood, DF-
   for Doug fir. Redwood used to have no prefix (185RAW, TNG-548-NAT), and
   old POs, sort runs, Shopify listings and saved links still say it that
   way. So wherever two SKUs are compared or a SKU is read for its size,
   a leading RW- is ignored: RW-185RAW and 185RAW are the same item. */
const skuKey = (s) => String(s || "").trim().toUpperCase().replace(/^RW-/, "");
const sameSku = (a, b) => !!a && !!b && skuKey(a) === skuKey(b);

// Finds the catalog item an imported line is talking about. The SKU the
// reader picked off our own list is trusted first; the rest is a fallback
// for older imports and for text the reader wasn't sure about, scoring
// how much of a product's SKU and name shows up in the description.
function matchProductForImport({ sku, description }, products) {
  const clean = (s) => String(s || "").toLowerCase().replace(/^\s*rw-/, "").replace(/[^a-z0-9]+/g, " ").trim();
  const wanted = clean(sku);
  if (wanted) {
    const exact = (products || []).find((p) => clean(p.sku) === wanted);
    if (exact) return exact;
  }
  const desc = clean(description);
  if (!desc) return null;
  const words = new Set(desc.split(" ").filter((w) => w.length > 1));
  let best = null, bestAt = [0, 0, 0];
  for (const p of products || []) {
    if (!p.sku || /^ZZ/i.test(p.sku) || p.sku === "NEW-SKU") continue;
    // Single characters are dropped: a SKU that reads as loose digits
    // ("S3S 1/2 X 7 X 4") otherwise scores a hit on every number buried
    // inside an unrelated size like 2x10x12.
    const skuWords = clean(p.sku).split(" ").filter((w) => w.length > 1);
    const nameWords = clean(p.name).split(" ").filter((w) => w.length > 1);
    if (!skuWords.length && !nameWords.length) continue;
    // A SKU appearing in the text is worth more than a stray shared word
    // like "redwood", which nearly every item here has in its name.
    const skuHits = skuWords.filter((w) => desc.includes(w)).length * 2;
    const nameHits = nameWords.filter((w) => words.has(w)).length;
    const share = (skuHits + nameHits) / (skuWords.length * 2 + nameWords.length);
    // Most words matched wins, before how big a share of the item's name
    // they were. Otherwise a short catch-all like REDWOOD CUSTOM beats the
    // exact size, since matching one word out of two scores well.
    const at = [skuHits + nameHits, nameHits, share];
    if (at[0] > bestAt[0] || (at[0] === bestAt[0] && (at[1] > bestAt[1] || (at[1] === bestAt[1] && at[2] > bestAt[2])))) {
      bestAt = at; best = p;
    }
  }
  // Half the item's words have to show up before we put words in the
  // crew's mouth. Below that, a person picks the item.
  return bestAt[2] >= 0.5 ? best : null;
}

// The board is read by title, so orders that come in on their own get the
// same shorthand the crew types by hand: whose it is, how much, what.
const surnameOf = (name) => {
  const parts = String(name || "").trim().replace(/[,.]/g, " ").split(/\s+/)
    .filter((w) => w && !/^(inc|llc|ltd|co|corp|company|the)$/i.test(w));
  return parts.length ? parts[parts.length - 1] : "";
};
// Enough of the item's name to recognise it, without the finish and sort
// details that follow the first comma ("1x8x5 Redwood, Painted, Sorted").
const basicItemName = (product, desc) => {
  const raw = product ? product.name : String(desc || "");
  return raw.split(",")[0].trim().slice(0, 40);
};
function importedWOTitle({ who, lines, products }) {
  const surname = surnameOf(who);
  const first = (lines || []).find((l) => (Number(l.qtySF) || 0) > 0) || (lines || [])[0];
  if (!first) return surname;
  const product = (products || []).find((p) => p.id === first.productId);
  const unit = first.displayUnit || "sf";
  const qty = convertQty(product, first.qtySF, "sf", unit);
  const rounded = nominal(qty);
  const more = (lines || []).length > 1 ? ` +${lines.length - 1} more` : "";
  return [surname, `${rounded} ${unitLabel(unit)}`, `${basicItemName(product, first.desc)}${more}`]
    .filter(Boolean).join(" · ");
}
// Resolves which raw product a sort-log entry refers to. Prefers the
// stable rawProductId (immune to renaming the SKU later); falls back to
// the legacy rawSku text match only for entries logged before this field
// existed, so old history doesn't just vanish.
/* ---------------- Inventory history ----------------
   Every change to a SKU's on-hand gets a row here: who, when, from what
   to what, and why. Counts, work, receiving and hand edits all land in
   the same place, so an item's history reads as one story rather than
   being scattered across the sort log, the PO units and nothing at all.

   Reasons are deliberately coarse — the detail lives on the record that
   caused the change, and this is the thread that ties them together. */
/* Stock floors at zero, and remembers how far past zero it was pushed.

   shortBy accumulates across batches so a SKU that keeps getting sorted
   after it has "run out" keeps growing its shortfall instead of resetting,
   and shortAt records when it last happened. Clearing it is what a real
   physical count does. */
function clampProducts(next, beforeMap) {
  return next.map((p) => {
    const prev = beforeMap.get(p.id);
    if (!prev) return p;
    let q = p;
    let short = 0;
    for (const key of ["onHand", "reworkQty", "wasteQty"]) {
      const v = Number(q[key]) || 0;
      if (v < 0) { short += -v; q = { ...q, [key]: 0 }; }
    }
    if (!short) return q;
    return { ...q, shortBy: (Number(prev.shortBy) || 0) + short, shortAt: today() };
  });
}

const ADJ_REASON = {
  count: "Physical count",
  work: "Production",
  receive: "Received",
  edit: "Hand edit",
};

function makeAdjustment({ productId, from, to, reason, note, by, sessionId }) {
  return {
    id: uid(),
    productId,
    at: new Date().toISOString(),
    from: Number(from) || 0,
    to: Number(to) || 0,
    delta: (Number(to) || 0) - (Number(from) || 0),
    reason: reason || "edit",
    note: note || "",
    by: by || "",
    sessionId: sessionId || "",
  };
}

/* ---------------- Work-log shape helpers ----------------
   The log holds two record shapes: the original Sort entries
   (rawBoards -> toN/toP/toMill/toWaste) and the generalised per-step ones
   (inboundBoards -> outboundBoards/wasteBoards). Reports and rate targets
   read through these so neither has to care which it's looking at. */
const logStep = (e) => e.step || "sorting";

/* Newest first, by when the work actually happened.

   The log list used to render the array in storage order, which is NOT
   chronological: mergeCollections appends records it has never seen to the
   END of the array, so every batch saved on another phone landed at the
   bottom. Combined with a 15-row cap that made six days of production look
   deleted — the rows were there the whole time, just past the cutoff. */
const byNewest = (a, b) =>
  String(b.startedAt || b.date || "").localeCompare(String(a.startedAt || a.date || ""));
const logBoardsIn = (e) => Number(e.inboundBoards ?? e.rawBoards) || 0;
const logBoardsOut = (e) =>
  e.outboundBoards != null
    ? Number(e.outboundBoards) || 0
    : (Number(e.toN) || 0) + (Number(e.toP) || 0) + (Number(e.toMill) || 0);
const logWaste = (e) => Number(e.wasteBoards ?? e.toWaste) || 0;

// Historical boards/hour for a step, and the goal we hold the crew to:
// 10% above whatever the current average is, so the bar moves as the
// floor gets faster. Only entries with a real timer count — logging a
// batch with no time would otherwise read as infinitely fast.
const TARGET_MULTIPLIER = 1.1;
function stepRate(sortLog, step) {
  // Time-only entries have no boards, so they'd drag the rate down.
  const rows = (sortLog || []).filter((e) => (!step || logStep(e) === step) && Number(e.seconds) > 0 && !e.timeOnly);
  const boards = rows.reduce((sum, e) => sum + logBoardsIn(e), 0);
  const seconds = rows.reduce((sum, e) => sum + (Number(e.seconds) || 0), 0);
  const rate = seconds > 0 ? boards / (seconds / 3600) : 0;
  return { boards, seconds, rate, target: rate * TARGET_MULTIPLIER, samples: rows.length };
}

// Services (installation, delivery) are sold, not stocked: no count, no
// square feet, no place on the floor. Like packaging they sell in their
// own unit: "ea" for a flat charge, or "sf" to price by the square foot.
// Packaging and shop supplies (clamps, straps, plastic, screws) both sit on
// a shelf and get counted by the each in their own unit. Only packaging
// shows up as a box for shipping.
// Safety gear (glasses, masks, gloves) is counted like shop supplies but has
// its own tab, so it's easy to see what the crew is running out of. Same for
// saw blades (chop saw, resaw), and for one-time purchases: things bought
// once for a job or a machine, like spacers for the gang rip.
const SHELF_CATS = ["packing", "supplies", "gear", "blades", "onetime"];
const isShelfStock = (p) => SHELF_CATS.includes(p?.category);
const isReorderable = isShelfStock;

/* Reorder button. An Amazon product link turns into an add-to-cart link, so
   one tap puts the usual amount in our cart (signed in on that phone or
   computer). Any other store's link just opens its page. */
function reorderLink(p) {
  const url = String(p?.reorderUrl || "").trim();
  if (!url) return "";
  const asin = url.match(/amazon\.[a-z.]+\/(?:[^?#]*\/)?(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i);
  if (asin) {
    const qty = Math.max(1, Math.round(Number(p.reorderQty) || 1));
    return `https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=${asin[1].toUpperCase()}&Quantity.1=${qty}`;
  }
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

function ReorderButton({ product, onOrdered, big }) {
  const href = reorderLink(product);
  if (!href) return null;
  const last = product.lastReorderedAt
    ? new Date(product.lastReorderedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <a
        href={href} target="_blank" rel="noopener noreferrer"
        onClick={(e) => { e.stopPropagation(); onOrdered && onOrdered(Date.now()); }}
        className={`inline-flex items-center gap-1 rounded-sm ${big ? "px-3 py-2 text-sm" : "px-2 py-1 text-xs"}`}
        style={{ background: C.moss, color: "#fff", fontWeight: 700, whiteSpace: "nowrap" }}
        title={/amazon\./i.test(href) ? "Adds it to our Amazon cart" : "Opens the store page"}
      >
        <ShoppingCart size={big ? 15 : 12} /> Reorder
      </a>
      {/* So two people don't both order the same box of masks. */}
      {last && <span style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint, whiteSpace: "nowrap" }}>last {last}</span>}
    </span>
  );
}

/* ---------------- Reorder cards (Ero, Dec 16) ----------------
   A red-topped 4 x 3 inch card hangs on each supply's bin at its reorder
   point. Whoever takes the last one scans it with the phone's own camera,
   which opens this app straight to a one-tap Reorder screen for that item.
   The request lands in Inventory for whoever buys, and Slack gets a note
   right away. When the order comes in, the card goes back on the bin.

   Cards always point at the live site, so a card printed from a laptop
   running the app locally still works on the shop floor. The QR has to be
   a real URL for the phone's camera to open it, which is too long for the
   tiny version-1 QR the unit labels use, so these use the qrcode package. */
const LIVE_APP = "https://gnws.vercel.app";
const reorderCardUrl = (p) => `${LIVE_APP}/?reorder=${encodeURIComponent(p.id)}`;
// Still waiting on someone: asked for, or ordered and not here yet.
const REORDER_OPEN = ["open", "ordered"];
const openReorderFor = (reorders, productId) =>
  (reorders || []).find((r) => r.productId === productId && REORDER_OPEN.includes(r.status)) || null;
const shortDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "");

// Six cards to a letter page, 2 across and 3 down, with dotted cut lines.
// Drawn straight into the PDF so they print at true size from any phone.
function reorderCardsPdf(items) {
  const W = 4, H = 3, PW = 8.5, PH = 11;
  const mx = (PW - 2 * W) / 2, my = (PH - 3 * H) / 2;
  const pdf = new jsPDF({ unit: "in", format: "letter", orientation: "portrait" });
  items.forEach((p, i) => {
    if (i > 0 && i % 6 === 0) pdf.addPage("letter", "portrait");
    const slot = i % 6;
    const x = mx + (slot % 2) * W, y = my + Math.floor(slot / 2) * H;
    const pad = 0.15, band = 0.55;
    pdf.setDrawColor(187, 187, 187); pdf.setLineWidth(0.006);
    pdf.setLineDashPattern([0.03, 0.03], 0); pdf.rect(x, y, W, H); pdf.setLineDashPattern([], 0);
    // Red band across the top, so a card is easy to spot on a full shelf.
    pdf.setFillColor(200, 16, 46); pdf.rect(x, y, W, band, "F");
    pdf.setTextColor(255, 255, 255);
    pdf.setFont("helvetica", "bold"); pdf.setFontSize(17); pdf.text("REORDER", x + pad, y + 0.36);
    pdf.setFontSize(9.5);
    pdf.text("Took the last one?", x + W - pad, y + 0.24, { align: "right" });
    pdf.text("Scan me.", x + W - pad, y + 0.40, { align: "right" });
    // QR on the right.
    const qs = 1.35, qx = x + W - pad - qs, qy = y + H - 0.42 - qs;
    try {
      const { modules } = QRCodeLib.create(reorderCardUrl(p), { errorCorrectionLevel: "M" });
      const n = modules.size, cell = qs / n;
      pdf.setFillColor(0, 0, 0);
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        if (modules.get(r, c)) pdf.rect(qx + c * cell, qy + r * cell, cell * 1.02, cell * 1.02, "F");
      }
    } catch (e) { /* a card with no code still says what to reorder */ }
    // What it is and how we buy it, on the left.
    const tx = x + pad, tw = qx - tx - 0.1;
    let ty = y + band + 0.3;
    pdf.setTextColor(0, 0, 0); pdf.setFont("helvetica", "bold"); pdf.setFontSize(12.5);
    pdf.splitTextToSize(p.name || p.sku || "", tw).slice(0, 2).forEach((ln) => { pdf.text(ln, tx, ty); ty += 0.2; });
    ty += 0.08;
    const qty = Number(p.reorderQty) > 0 ? `${p.reorderQty} ${p.unitLabel || ""}`.trim() : "";
    [["SKU", p.sku], ["Vendor", p.reorderVendor], ["Order", qty], ["Shelf", p.shelfSpot]].forEach(([label, val]) => {
      pdf.setFont("helvetica", "normal"); pdf.setFontSize(7.5); pdf.setTextColor(85, 85, 85); pdf.text(label, tx, ty);
      if (val) {
        pdf.setFont("helvetica", "bold"); pdf.setFontSize(9); pdf.setTextColor(0, 0, 0);
        pdf.text(pdf.splitTextToSize(String(val), tw - 0.48)[0], tx + 0.48, ty);
      } else {
        pdf.setDrawColor(153, 153, 153); pdf.line(tx + 0.48, ty + 0.02, tx + tw, ty + 0.02);
      }
      ty += 0.2;
    });
    pdf.setFillColor(242, 242, 242); pdf.rect(x + 0.02, y + H - 0.32, W - 0.04, 0.3, "F");
    pdf.setFont("helvetica", "bold"); pdf.setFontSize(8); pdf.setTextColor(0, 0, 0);
    pdf.text("Scan, tap Reorder, then drop this card in the red box.", x + W / 2, y + H - 0.13, { align: "center" });
  });
  return pdf;
}

/* What the phone shows after a card is scanned. One big button, because
   it's being tapped with dusty hands. If someone already asked for this
   item and it hasn't come in, it says so instead of asking twice. */
function ReorderScanModal({ product, reorders, team, me, onPickMe, onRequest, onClose }) {
  const [note, setNote] = useState("");
  const [who, setWho] = useState(me || "");
  const [done, setDone] = useState(false);
  const open = product ? openReorderFor(reorders, product.id) : null;
  const qty = product && Number(product.reorderQty) > 0 ? `${product.reorderQty} ${product.unitLabel || ""}`.trim() : "";
  const big = { fontSize: 15, lineHeight: 1.4 };
  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm w-full max-w-md mx-auto my-8 overflow-hidden" style={{ background: C.panel }}>
        <div className="flex items-center justify-between px-5 py-3" style={{ background: "#C8102E", color: "#fff" }}>
          <div style={{ fontWeight: 900, fontSize: 18, letterSpacing: "0.04em" }}>REORDER</div>
          <button onClick={onClose} aria-label="Close" style={{ color: "#fff" }}><X size={20} /></button>
        </div>
        <div className="p-5">
          {!product ? (
            <div style={big}>This card's item isn't in GNWS Ops anymore. Let Ero know so he can print a new one.</div>
          ) : (
            <>
              <div style={{ fontWeight: 800, fontSize: 18 }}>{product.name}</div>
              <div className="text-xs mb-3" style={{ fontFamily: MONO, color: C.faint }}>
                {product.sku} · {num(Number(product.onHand) || 0)} {product.unitLabel || "ea"} on hand
                {product.shelfSpot ? ` · ${product.shelfSpot}` : ""}
              </div>
              {done ? (
                <div style={big}>
                  <div style={{ fontWeight: 800, marginBottom: 6 }}>Got it, thanks.</div>
                  It's on the reorder list. Drop the card in the red box, and it goes back on the bin when the new ones come in.
                </div>
              ) : open ? (
                <div style={big}>
                  <div style={{ fontWeight: 800, marginBottom: 6 }}>
                    {open.status === "ordered" ? `Already ordered on ${shortDay(open.orderedAt)}.` : "Already asked for."}
                  </div>
                  {open.by || "Someone"} asked on {shortDay(open.at)}, so there's nothing more to do. Drop the card in the red box.
                </div>
              ) : (
                <>
                  {qty && <div className="text-sm mb-3">We usually order <b>{qty}</b>{product.reorderVendor ? ` from ${product.reorderVendor}` : ""}.</div>}
                  {!me && (
                    <Field label="Who's asking">
                      <div className="flex flex-wrap gap-1.5 mt-1">
                        {(team || []).map((name) => (
                          <button
                            key={name} onClick={() => setWho(name)}
                            className="px-3 py-2 rounded-sm text-sm"
                            style={{ background: who === name ? C.ink : "#fff", color: who === name ? "#fff" : C.ink, border: `1px solid ${who === name ? C.ink : C.kraftDark}` }}
                          >
                            {name}
                          </button>
                        ))}
                      </div>
                    </Field>
                  )}
                  <Field label="Note (optional)">
                    <input style={inputStyle} value={note} placeholder="e.g. need it by Friday" onChange={(e) => setNote(e.target.value)} />
                  </Field>
                  <button
                    onClick={() => {
                      if (who && who !== me) onPickMe(who);
                      onRequest({ product, by: who, note: note.trim() });
                      setDone(true);
                    }}
                    className="w-full mt-4 py-4 rounded-sm"
                    style={{ background: "#C8102E", color: "#fff", fontWeight: 900, fontSize: 18 }}
                  >
                    Reorder it
                  </button>
                </>
              )}
            </>
          )}
          {(done || open || !product) && (
            <div className="mt-4"><Btn big kind="primary" onClick={onClose}>Done</Btn></div>
          )}
        </div>
      </div>
    </div>
  );
}

/* The list of asks waiting on someone to buy, at the top of Inventory.
   Mark ordered once it's bought, then Got it in when it arrives. */
function ReorderRequests({ reorders, products, onChange, onOrdered, me }) {
  const [justIn, setJustIn] = useState("");
  const waiting = (reorders || []).filter((r) => REORDER_OPEN.includes(r.status))
    .slice().sort((a, b) => (a.at || "").localeCompare(b.at || ""));
  if (!waiting.length && !justIn) return null;
  const patch = (id, p) => onChange((reorders || []).map((r) => (r.id === id ? { ...r, ...p } : r)));
  const now = () => new Date().toISOString();
  return (
    <div className="rounded-sm p-3 mb-3" style={{ background: C.panel, border: `2px solid #C8102E` }}>
      <div style={{ fontFamily: MONO, fontSize: 10, color: "#C8102E", letterSpacing: "0.08em", fontWeight: 800, marginBottom: 6 }}>
        REORDER REQUESTS · {waiting.length}
      </div>
      {justIn && (
        <div className="text-sm mb-2 px-2 py-1.5 rounded-sm" style={{ background: C.paper }}>
          {justIn} <button className="underline text-xs ml-1" onClick={() => setJustIn("")}>OK</button>
        </div>
      )}
      <div className="space-y-2">
        {waiting.map((r) => {
          const p = products.find((x) => x.id === r.productId);
          const qty = p && Number(p.reorderQty) > 0 ? `${p.reorderQty} ${p.unitLabel || ""}`.trim() : "";
          return (
            <div key={r.id} className="flex flex-wrap items-center gap-2 text-sm pb-2" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <div className="flex-1" style={{ minWidth: 180 }}>
                <div style={{ fontWeight: 700 }}>{p?.name || r.name} <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{p?.sku || r.sku}</span></div>
                <div className="text-xs" style={{ color: C.faint }}>
                  {r.status === "ordered" ? `Ordered ${shortDay(r.orderedAt)}${r.orderedBy ? ` by ${r.orderedBy}` : ""}` : `Asked ${shortDay(r.at)} by ${r.by || "someone"}`}
                  {qty ? ` · usually ${qty}` : ""}{p?.reorderVendor ? ` · ${p.reorderVendor}` : ""}
                  {r.note ? ` · "${r.note}"` : ""}
                </div>
              </div>
              {r.status === "open" && p && <ReorderButton product={p} onOrdered={(t) => onOrdered(p, t)} />}
              {r.status === "open" ? (
                <Btn onClick={() => patch(r.id, { status: "ordered", orderedAt: now(), orderedBy: me || "" })}><ShoppingCart size={13} /> Mark ordered</Btn>
              ) : (
                <Btn onClick={() => {
                  patch(r.id, { status: "received", receivedAt: now(), receivedBy: me || "" });
                  setJustIn(`${p?.name || r.name} is in. Hang its reorder card back on the bin.`);
                }}><Check size={13} /> Got it in</Btn>
              )}
              <button
                title="Cancel this request" className="opacity-40 hover:opacity-100"
                onClick={() => patch(r.id, { status: "cancelled", cancelledAt: now(), cancelledBy: me || "" })}
              >
                <X size={15} />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
const isService = (p) => p?.category === "service";
const canonicalUnitFor = (p) =>
  p.category === "paint" ? "gal" : (isShelfStock(p) || isService(p)) ? (p.unitLabel || "ea") : (p.kind === "sf" ? "sf" : "board");
const hasSF = (p) => canonicalUnitFor(p) === "sf" || Object.keys(buildUnitGraph(p)).includes("sf");
// Trim and similar narrow pieces are counted by the piece, not the square
// foot: 120 trim pieces is only 56 SF, which reads like almost nothing on
// an order (Ero, Dec 8). Square feet is still what's stored behind the
// scenes; these products just show pieces and linear feet instead.
const countsByPiece = (p) => p?.countBy === "pieces";
function pieceCounts(p, qtySF) {
  const per = Number(p?.sfPerBoard) || Number(p?.sfPerPlank) || 0;
  const pcs = per > 0 ? (Number(qtySF) || 0) / per : 0;
  const len = Number(p?.lengthIn) || 0;
  return { pcs, linFt: len > 0 ? (pcs * len) / 12 : null, per };
}
const pieceText = (p, qtySF) => {
  const { pcs, linFt } = pieceCounts(p, qtySF);
  return `${fmtConv(Math.round(pcs * 10) / 10)} pcs${linFt != null ? ` (${fmtConv(Math.round(linFt))} lin ft)` : ""}`;
};
// A product names its raw source one of two ways: a finished SF good
// points at it directly (sourceBoardSku), while a sorted-but-unmilled
// board (185N/185P — sold as-is to customers who want unmilled stock)
// shares a groupId with its raw sibling instead — same pattern SortingTab
// uses to find where boards land.
const findRawSource = (p, products) => {
  if (!p) return null;
  if (p.sourceBoardSku) return products.find((r) => sameSku(r.sku, p.sourceBoardSku)) || null;
  if (p.groupId) return products.find((r) => r.groupId === p.groupId && r.role === "raw") || null;
  return null;
};

const resolveRawProduct = (entry, products) => {
  if (entry?.rawProductId) return products.find((p) => p.id === entry.rawProductId) || null;
  if (entry?.rawSku) return products.find((p) => sameSku(p.sku, entry.rawSku)) || null;
  return null;
};
const today = () => new Date().toISOString().slice(0, 10);
// Unit conversions leave crumbs like 999.99 SF for a 1,000 SF unit. A
// quantity that's a hair off a whole number shows as the whole number.
const nominal = (n) => {
  const v = Number(n) || 0;
  const whole = Math.round(v);
  return Math.abs(v - whole) <= Math.max(0.02, Math.abs(v) * 0.00002) ? whole : Math.round(v * 100) / 100;
};
const num = (n, d = 0) => (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const money = (n) => (Number(n) || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });

// Wood conversions all route through "board" as the hub unit — that's
// what makes box and pallet relate correctly to SF and planks without
// Builds a unit graph for one SKU: each node is a unit name, each edge a
// multiplier (1 of nodeA = factor of nodeB). Both the built-in fields
// (planksPerBoard, sfPerBoard, boardsPerUnit) and the open-ended
// "qtyA unitA = qtyB unitB" conversions list feed the same graph, so
// board/plank/sf/pallet/box/anything-custom all interconvert correctly
// as long as SOME chain of edges connects them.
function buildUnitGraph(product) {
  const graph = {};
  const addEdge = (uA, uB, factor) => {
    if (!uA || !uB || !(factor > 0)) return;
    graph[uA] = graph[uA] || {};
    graph[uB] = graph[uB] || {};
    graph[uA][uB] = factor;
    graph[uB][uA] = 1 / factor;
  };
  if (Number(product?.planksPerBoard) > 0) addEdge("board", "plank", Number(product.planksPerBoard));
  const sfb = Number(product?.sfPerBoard) || (Number(product?.sfPerPlank) || 0) * (Number(product?.planksPerBoard) || 0);
  if (sfb > 0) addEdge("board", "sf", sfb);
  // A unit (pallet) is the SKU's own count, or the company standard for
  // its width (300 boards of 1x8, 400 of 1x6) when it doesn't say.
  const bpu = Number(product?.boardsPerUnit) || standardBoardsPerUnit(product);
  if (bpu > 0) addEdge("pallet", "board", bpu);
  if (Number(product?.boardsPerBox) > 0) addEdge("box", "board", Number(product.boardsPerBox));
  (product?.conversions || []).forEach((c) => {
    const qtyA = Number(c.qtyA), qtyB = Number(c.qtyB);
    if (c.unitA && c.unitB && qtyA > 0 && qtyB > 0) addEdge(c.unitA, c.unitB, qtyB / qtyA);
  });
  return graph;
}
function convertViaGraph(product, qty, fromUnit, toUnit) {
  const q = Number(qty) || 0;
  if (fromUnit === toUnit) return q;
  const graph = buildUnitGraph(product);
  const visited = new Set([fromUnit]);
  const queue = [[fromUnit, 1]];
  while (queue.length) {
    const [node, mult] = queue.shift();
    if (node === toUnit) return q * mult;
    const neighbors = graph[node] || {};
    for (const next in neighbors) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push([next, mult * neighbors[next]]);
      }
    }
  }
  return q; // no path between these two units yet — return unconverted rather than crash
}
function toGallons(product, qty, fromUnit) {
  const q = Number(qty) || 0;
  if (fromUnit === "gal") return q;
  if (fromUnit === "qt") return q / 4;
  // Paint comes in buckets of different sizes (white is 5 gallons, the
  // rest 1), so a bucket count turns into gallons by the paint's own size.
  if (fromUnit === "bucket") return q * (Number(product?.galPerBucket) > 0 ? Number(product.galPerBucket) : 1);
  if (fromUnit === "sf") {
    const sfg = Number(product?.sfPerGallon) || 0;
    return sfg > 0 ? q / sfg : q;
  }
  return q;
}
function toQuarts(product, qty, fromUnit) {
  return toGallons(product, qty, fromUnit) * 4;
}
function convertQty(product, qty, fromUnit, toUnit) {
  if (fromUnit === toUnit) return Number(qty) || 0;
  if (product?.category === "paint") {
    if (toUnit === "gal") return toGallons(product, qty, fromUnit);
    if (toUnit === "qt") return toQuarts(product, qty, fromUnit);
    if (toUnit === "bucket") {
      const per = Number(product?.galPerBucket) > 0 ? Number(product.galPerBucket) : 1;
      return toGallons(product, qty, fromUnit) / per;
    }
    if (toUnit === "sf") {
      const gal = toGallons(product, qty, fromUnit);
      const sfg = Number(product?.sfPerGallon) || 0;
      return sfg > 0 ? gal * sfg : gal;
    }
    return Number(qty) || 0;
  }
  return convertViaGraph(product, qty, fromUnit, toUnit);
}
function unitsFor(product) {
  if (!product) return ["sf", "board", "plank"];
  if (product.category === "paint") return ["gal", "bucket", "qt", "sf"];
  if (isShelfStock(product) || isService(product)) return [product.unitLabel || "ea"];
  const units = new Set(["board", "plank", "sf"]);
  const graph = buildUnitGraph(product);
  Object.keys(graph).forEach((u) => units.add(u));
  return Array.from(units);
}
const unitLabel = (u) => (u === "sf" ? "SF" : u === "board" ? "boards" : u === "plank" ? "planks" : u === "gal" ? "gal" : u === "qt" ? "qt" : u === "box" ? "boxes" : u === "bucket" ? "buckets" : u === "pallet" ? "pallets" : u);

const inputStyle = {
  border: `1px solid ${C.kraftDark}`,
  background: "#fff",
  color: C.ink,
  borderRadius: 3,
  padding: "8px 10px",
  fontSize: 15,
  width: "100%",
  outline: "none",
};

const Field = ({ label, children, w, required }) => (
  <label className="block" style={{ width: w }}>
    <span className="block text-xs uppercase tracking-wider mb-1" style={{ color: C.faint, fontFamily: MONO }}>
      {label}{required && <span style={{ color: C.redwood }}> *</span>}
    </span>
    {children}
  </label>
);

const Btn = ({ children, onClick, kind = "ghost", title, disabled, big }) => {
  const styles = {
    primary: { background: C.redwood, color: "#fff", border: `1px solid ${C.redwoodDark}` },
    // Solid, not transparent. These sit on dark ink panels as often as on the
    // light page, and dark-on-transparent made them invisible on the dark ones.
    ghost: { background: "#fff", color: C.ink, border: `1px solid ${C.kraftDark}` },
    dark: { background: C.ink, color: "#fff", border: `1px solid ${C.ink}` },
    moss: { background: C.moss, color: "#fff", border: `1px solid ${C.moss}` },
  }[kind];
  return (
    <button
      onClick={onClick} title={title} disabled={disabled}
      className="inline-flex items-center gap-1.5 rounded-sm transition-opacity hover:opacity-85 disabled:opacity-40"
      style={{
        ...styles, fontFamily: MONO, letterSpacing: "0.03em",
        fontSize: big ? 15 : 12, padding: big ? "12px 18px" : "7px 12px",
      }}
    >
      {children}
    </button>
  );
};

function UnitSwitchInput({ product, value, canonicalUnit, onChange, displayUnit, onDisplayUnitChange, width = 90 }) {
  const units = unitsFor(product);
  const shown = convertQty(product, value, canonicalUnit, displayUnit);
  const shownRounded = Number.isFinite(shown) ? nominal(shown) : "";
  return (
    <div className="flex items-center gap-1">
      <input
        type="number" style={{ ...inputStyle, width, textAlign: "right", fontFamily: MONO }}
        value={shownRounded}
        onChange={(e) => {
          const entered = e.target.value;
          const canon = convertQty(product, entered, displayUnit, canonicalUnit);
          onChange(Number.isFinite(canon) ? canon : 0);
        }}
      />
      {units.length > 1 ? (
        <select
          style={{ ...inputStyle, width: 78, padding: "8px 4px", fontFamily: MONO, fontSize: 12 }}
          value={displayUnit} onChange={(e) => onDisplayUnitChange(e.target.value)}
        >
          {units.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
        </select>
      ) : (
        <span style={{ fontFamily: MONO, fontSize: 12, color: C.faint, width: 60 }}>{unitLabel(units[0])}</span>
      )}
    </div>
  );
}

// Simplified to two real states — the old 5-stage pipeline (sorting →
// milling → packed) assumed every order gets milled, which isn't true;
// the per-line Process Steps checklist above tracks the real detail now.
// This is just open vs. done, with a direct one-click way to push an
// order through rather than clicking through stages that don't apply.
// The stages a job moves through on the floor. Labels and colors for the
// middle stages have always existed here; the flow itself used to be
// collapsed to just open/shipped, which made the board useless. Older work
// orders carrying only "not_started"/"shipped" still land correctly on the
// first and last columns, so no data migration is needed.
const STATUS_FLOW = ["not_started", "sorting", "milling", "packed", "shipped"];
const STATUS_LABEL = {
  not_started: "Open", sorting: "Sorting", milling: "Milling", packed: "Packed", shipped: "Shipped",
};
// What "still on the floor" means for work-order pickers on the log
// forms — packed and shipped orders are done, so logging against them
// would just be a mistake waiting to happen.
const ACTIVE_WO_STATUSES = ["not_started", "sorting", "milling"];

// Shipped orders stay in the Active view for this long, so the crew can
// still see what just went out, then archive themselves.
const SHIPPED_STAYS_DAYS = 10;
// The board's Shipped column shows only this many, newest first.
const SHIPPED_ON_BOARD = 12;
// When it shipped. Orders from before we stamped a real ship time count
// from their planned ship date instead, so they age off too.
function woShippedOn(w) {
  const stamped = Date.parse(w.shippedAt || "");
  if (Number.isFinite(stamped)) return stamped;
  const planned = Date.parse(w.shipDate ? `${w.shipDate}T12:00:00` : "");
  return Number.isFinite(planned) ? planned : NaN;
}
const shippedRecently = (w) => w.status === "shipped" && !(woShippedOn(w) < Date.now() - SHIPPED_STAYS_DAYS * 86400000);
const STATUS_COLOR = {
  not_started: C.faint, sorting: C.gold, milling: C.redwood, packed: C.moss, shipped: C.ink,
};

// The granular steps that actually happen to a given line item — set as
// defaults on the product itself (what this SKU usually needs), then
// copied onto each work order line when that product is picked, and
// editable per-order from there since not every order needs every step
// (e.g. a sorted-only order skips milling entirely).
const PROCESS_STEPS = [
  { id: "sorting", label: "Sort" },
  { id: "chop", label: "Chop" },
  { id: "metal", label: "Metal" },
  { id: "rip", label: "Rip" },
  { id: "resaw", label: "Resaw" },
  { id: "plane", label: "Plane" },
  // Sent out to the mill. Their work, not ours, so it carries no labor
  // estimate; it's here so the order shows it's away and the trip runs
  // as one load.
  { id: "mill", label: "At mill" },
  { id: "mold", label: "Mould" },
  { id: "brush", label: "Brush 1" },
  { id: "paint", label: "Paint" },
  { id: "distress", label: "Brush 2" },
  { id: "trim", label: "Trim" },
  { id: "pack", label: "Pack" },
  { id: "ship", label: "Ship" },
];
const defaultSteps = () => PROCESS_STEPS.reduce((acc, s) => ({ ...acc, [s.id]: false }), {});
// Loading the truck is clocked like any step, but it's for the whole
// order, not one line, so it isn't a box to check on each line. Anywhere
// that lists the kinds of work (hours, logs, reports) uses WORK_STEPS.
const LOAD_STEP = { id: "load", label: "Load truck" };
const WORK_STEPS = [...PROCESS_STEPS, LOAD_STEP];

const fmtDuration = (seconds) => {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
};
const hoursDecimal = (seconds) => (Number(seconds) || 0) / 3600;

// `onDark` is for the app header, where this sits on the dark ink bar and
// needs light text. On a normal light panel it must use the standard input
// colors — white-on-white is otherwise invisible.
/* Shows a quantity in every unit the SKU knows about at once — boards,
   pallets, square feet, boxes — and lets you type into any of them, with
   the rest following. Everything still stores in the canonical unit; the
   other boxes are just views onto it.

   The focused box keeps whatever you literally typed rather than being
   re-derived, otherwise typing "12" pallets would convert after the "1"
   and rewrite the box out from under you. */
const Badge = ({ children, color }) => (
  <span className="px-2 py-0.5 rounded-sm text-xs font-bold" style={{ background: color, color: "#fff", fontFamily: MONO }}>{children}</span>
);

/* ---------------- DataTable: the one list layout every tab uses ----------
   Every browsable collection in this app (customers, vendors, inventory,
   quotes, sales orders, work orders, purchase orders) renders through
   this, so they all sort, search, and archive the same way.

   - Click a column header to sort by it; click again to flip direction.
   - Drag a row by its grip to hand-order it; dragging always switches the
     view back to "manual" order (same array-splice mechanic as GNWS Ops's
     nav-tab reordering).
   - `pinnedId` floats a just-created row to the very top regardless of
     sort, so a new record never gets buried alphabetically mid-list.
   - Archiving is opt-in per tab (`onToggleArchive`): archived rows drop
     out of the list until "Show archived" is ticked, instead of being
     deleted outright. -------------------------------------------------- */

function DataTable({
  items, setItems, columns, onRowClick, keyFor = (x) => x.id,
  searchable, searchText, pinnedId,
  isArchived, onToggleArchive, archiveLabel = "archived",
  emptyText = "Nothing here yet.",
}) {
  const [sortBy, setSortBy] = useState("manual");
  const [sortDir, setSortDir] = useState("asc");
  const [draggedId, setDraggedId] = useState(null);
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  const archivedCount = isArchived ? items.filter(isArchived).length : 0;

  let working = items;
  if (isArchived && !showArchived) working = working.filter((x) => !isArchived(x) || keyFor(x) === pinnedId);
  if (searchable && query.trim()) {
    const q = query.trim().toLowerCase();
    working = working.filter((x) => (searchText ? searchText(x) : "").toLowerCase().includes(q));
  }

  const sortCol = columns.find((c) => c.id === sortBy);
  let shown = sortCol
    ? working.slice().sort((a, b) => {
        const av = sortCol.sortValue(a);
        const bv = sortCol.sortValue(b);
        const cmp = typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv), undefined, { numeric: true });
        return sortDir === "asc" ? cmp : -cmp;
      })
    : working;

  if (pinnedId) {
    const pinned = shown.find((x) => keyFor(x) === pinnedId);
    if (pinned) shown = [pinned, ...shown.filter((x) => keyFor(x) !== pinnedId)];
  }

  const reorder = (targetId) => {
    if (!draggedId || draggedId === targetId || !setItems) return;
    const dragged = items.find((x) => keyFor(x) === draggedId);
    const without = items.filter((x) => keyFor(x) !== draggedId);
    const targetIndex = without.findIndex((x) => keyFor(x) === targetId);
    without.splice(targetIndex === -1 ? without.length : targetIndex, 0, dragged);
    setItems(without);
    setSortBy("manual");
  };

  const toggleSort = (colId) => {
    if (sortBy === colId) setSortDir(sortDir === "asc" ? "desc" : "asc");
    else { setSortBy(colId); setSortDir("asc"); }
  };

  const showToolbar = searchable || archivedCount > 0;

  return (
    <div>
      {showToolbar && (
        <div className="flex flex-wrap items-center gap-3 mb-2">
          {searchable && (
            <div className="relative" style={{ flex: "1 1 240px", maxWidth: 360 }}>
              <Search size={13} style={{ position: "absolute", left: 9, top: 10, color: C.faint }} />
              <input
                style={{ ...inputStyle, paddingLeft: 28, fontSize: 13 }}
                placeholder="Search…" value={query} onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}
          {archivedCount > 0 && (
            <label className="flex items-center gap-1.5 text-xs" style={{ color: C.faint, fontFamily: MONO }}>
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
              Show {archiveLabel} ({archivedCount})
            </label>
          )}
        </div>
      )}

      <div className="rounded-sm overflow-hidden overflow-x-auto" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <table className="w-full" style={{ borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ background: C.kraft }}>
              {setItems && <th style={{ width: 28 }}></th>}
              {columns.map((c) => (
                <th
                  key={c.id} onClick={() => c.sortValue && toggleSort(c.id)}
                  className="text-left px-3 py-2"
                  style={{ fontFamily: MONO, fontSize: 11, letterSpacing: "0.05em", color: C.faint, cursor: c.sortValue ? "pointer" : "default", userSelect: "none", whiteSpace: "nowrap" }}
                >
                  {c.label}{sortBy === c.id ? (sortDir === "asc" ? " ▲" : " ▼") : ""}
                </th>
              ))}
              {onToggleArchive && <th style={{ width: 34 }}></th>}
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr><td colSpan={columns.length + 2} className="px-4 py-8 text-center text-sm" style={{ color: C.faint }}>
                {query.trim() ? `No matches for "${query.trim()}".` : emptyText}
              </td></tr>
            )}
            {shown.map((item) => {
              const id = keyFor(item);
              const archived = isArchived ? isArchived(item) : false;
              return (
                <tr
                  key={id}
                  draggable={!!setItems}
                  onDragStart={() => setDraggedId(id)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); reorder(id); setDraggedId(null); }}
                  onDragEnd={() => setDraggedId(null)}
                  onClick={() => onRowClick(item)}
                  style={{
                    borderBottom: `1px solid ${C.kraft}`, cursor: "pointer",
                    opacity: draggedId === id ? 0.4 : archived ? 0.5 : 1,
                    background: id === pinnedId ? "#fffaf0" : undefined,
                  }}
                >
                  {setItems && (
                    <td className="px-2 text-center" style={{ color: C.kraftDark, cursor: "grab" }} onClick={(e) => e.stopPropagation()}>
                      <GripVertical size={14} />
                    </td>
                  )}
                  {columns.map((c) => (
                    <td key={c.id} className="px-3 py-2">{c.render(item)}</td>
                  ))}
                  {onToggleArchive && (
                    <td className="px-2 text-center" onClick={(e) => { e.stopPropagation(); onToggleArchive(item); }}>
                      <button
                        title={archived ? `Restore from ${archiveLabel}` : `Move to ${archiveLabel}`}
                        className="opacity-40 hover:opacity-100"
                      >
                        {archived ? <RotateCcw size={13} /> : <Archive size={13} />}
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MultiUnitQty({ product, value, onChange, disabled }) {
  const [editing, setEditing] = useState(null); // { unit, raw }
  const canonical = canonicalUnitFor(product);
  // Only units this SKU actually defines a conversion for. unitsFor() always
  // seeds board/plank/sf, which would show "3,498 planks" for a product with
  // no plank conversion at all — implying 1:1 when nothing of the sort is set.
  const graph = buildUnitGraph(product);
  const shown = [canonical, ...Object.keys(graph).filter((u) => u !== canonical)];

  const display = (u) => {
    if (editing && editing.unit === u) return editing.raw;
    const q = convertQty(product, value, canonical, u);
    if (!Number.isFinite(q)) return "";
    // Boards and boxes come in whole numbers; SF and pallets don't.
    const dp = u === "board" || u === "plank" ? 0 : 2;
    return String(Math.round(q * 10 ** dp) / 10 ** dp);
  };

  return (
    <div className="flex flex-wrap gap-2">
      {shown.map((u) => (
        <Field key={u} label={unitLabel(u)} w={104}>
          <input
            type="number" style={{ ...inputStyle, fontFamily: MONO, textAlign: "right" }}
            value={display(u)} disabled={disabled}
            onFocus={() => setEditing({ unit: u, raw: display(u) })}
            onBlur={() => setEditing(null)}
            onChange={(e) => {
              const raw = e.target.value;
              setEditing({ unit: u, raw });
              const asCanonical = convertQty(product, raw, u, canonical);
              onChange(Number.isFinite(asCanonical) ? asCanonical : 0);
            }}
          />
        </Field>
      ))}
    </div>
  );
}


/* Who's on this batch. Sorting is regularly a two-person job, and the log
   only ever had room for one name, so the second person's work went
   unrecorded. Tap a name to add or drop them.

   The first name picked also becomes the app-wide "who's working", so the
   header and the time clock keep pointing at a real person. */
function CrewSelect({ team, crew, onChange, onAddMember, label = "Who's working on this" }) {
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const toggle = (name) => onChange(crew.includes(name) ? crew.filter((n) => n !== name) : [...crew, name]);
  const commit = () => {
    const n = newName.trim();
    if (n) { onAddMember(n); onChange([...crew.filter((x) => x !== n), n]); }
    setAdding(false); setNewName("");
  };
  return (
    <div>
      <div className="flex items-center gap-1.5 mb-1.5" style={{ fontSize: 11, fontWeight: 700, color: C.faint, fontFamily: MONO, letterSpacing: 0.4 }}>
        <User size={13} /> {label.toUpperCase()}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {team.map((t) => {
          const on = crew.includes(t);
          return (
            <button
              key={t} onClick={() => toggle(t)}
              className="px-3 py-2 rounded-sm"
              style={{
                fontFamily: MONO, fontSize: 13, fontWeight: on ? 700 : 400,
                background: on ? C.ink : "transparent",
                color: on ? "#fff" : C.ink,
                border: `1px solid ${on ? C.ink : C.kraftDark}`,
              }}
            >
              {on ? "\u2713 " : ""}{t}
            </button>
          );
        })}
        {adding ? (
          <span className="flex items-center gap-1">
            <input
              autoFocus style={{ ...inputStyle, width: 120, padding: "6px 8px", fontSize: 13 }}
              value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Name"
              onKeyDown={(e) => {
                if (e.key === "Enter") commit();
                if (e.key === "Escape") { setAdding(false); setNewName(""); }
              }}
            />
            <button onClick={commit} style={{ color: C.kraftDark }}><Check size={15} /></button>
          </span>
        ) : (
          <button
            onClick={() => setAdding(true)}
            className="px-3 py-2 rounded-sm"
            style={{ fontFamily: MONO, fontSize: 13, color: C.faint, border: `1px dashed ${C.kraftDark}` }}
          >
            + Add name
          </button>
        )}
      </div>
      {crew.length === 0 && (
        <div className="mt-1.5 text-xs" style={{ color: C.warn }}>Tap your name — more than one if two of you are on it.</div>
      )}
    </div>
  );
}

/* ---------------- Phone Back button ----------------
   Android and iOS both treat Back as "up one level". This is a single
   page, so nothing here ever created a history entry — which meant the
   very first Back press left the site entirely. On a phone, with the app
   pinned to the home screen, that reads as the whole app disappearing.

   Instead of threading a router through everything, any screen that can
   be "backed out of" — a detail view, a modal, a print sheet — registers
   itself here while it is open. One spare history entry is kept armed at
   all times; a Back press pops that entry, we close the innermost layer
   ourselves, and re-arm. Only when there is nothing left to close does
   Back actually leave. */
const backLayers = [];

/* One spare history entry is kept in front of us so a Back press always
   has something to pop. It gets consumed on every press, so anything that
   moves around inside the app re-arms it — otherwise letting one press
   through to leave would leave Back permanently dead. */
let backArmed = false;
function armBack() {
  if (backArmed) return;
  try { window.history.pushState({ gnws: 1 }, ""); backArmed = true; } catch { /* history unavailable */ }
}

function useBackLayer(active, close) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!active) return;
    // Registered by identity, so unmounting removes the right one even
    // when several layers are stacked.
    const entry = { close: () => closeRef.current() };
    backLayers.push(entry);
    armBack();
    return () => {
      const i = backLayers.indexOf(entry);
      if (i >= 0) backLayers.splice(i, 1);
    };
  }, [active]);
}

function WhoSelect({ team, current, onChange, onAddMember, onDark = false, big = false }) {
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  return (
    <div className="flex items-center gap-2">
      <User size={14} style={{ color: C.kraftDark }} />
      {adding ? (
        <div className="flex items-center gap-1">
          <input
            autoFocus style={{ ...inputStyle, width: 120, padding: "4px 8px", fontSize: 13 }}
            value={newName} onChange={(e) => setNewName(e.target.value)}
            placeholder="Name"
            onKeyDown={(e) => {
              if (e.key === "Enter" && newName.trim()) { onAddMember(newName.trim()); onChange(newName.trim()); setAdding(false); setNewName(""); }
              if (e.key === "Escape") { setAdding(false); setNewName(""); }
            }}
          />
          <button onClick={() => { if (newName.trim()) { onAddMember(newName.trim()); onChange(newName.trim()); } setAdding(false); setNewName(""); }} style={{ color: C.kraftDark }}><Check size={14} /></button>
        </div>
      ) : (
        <select
          style={{
            ...inputStyle,
            width: big ? "100%" : 140,
            padding: big ? "10px 12px" : "4px 8px",
            fontSize: big ? 16 : 13,
            ...(onDark ? { background: "transparent", color: "#fff", borderColor: "#4a423a" } : null),
          }}
          value={current || ""}
          onChange={(e) => (e.target.value === "__add" ? setAdding(true) : onChange(e.target.value))}
        >
          <option value="">Who's working?</option>
          {team.map((t) => <option key={t} value={t}>{t}</option>)}
          <option value="__add">+ Add name…</option>
        </select>
      )}
    </div>
  );
}

// What a painted line will use, and whether the shelf can cover it once
// every other open order's paint is taken out too.
function LinePaintNeed({ line, wo, products, workOrders }) {
  const need = linePaintNeed(line, wo, products);
  if (!need) return null;
  if (!need.paint) {
    return <span className="ml-2" style={{ fontFamily: MONO, fontSize: 11, color: C.redwood, fontWeight: 700 }}>no paint picked for this color</span>;
  }
  const row = paintStatus(workOrders, products).rows.find((r) => r.paint.id === need.paint.id);
  const short = row && row.left < 0;
  const low = row && row.low;
  const name = need.paint.name.replace(/^Graphene Stone\s*[^\w]*\s*/i, "");
  const g = (n) => Math.round(n * 10) / 10;
  return (
    <span className="ml-2 rounded-sm px-1.5" style={{ fontFamily: MONO, fontSize: 11, fontWeight: 700, background: short ? C.redwood : low ? C.gold : C.kraft, color: short || low ? "#fff" : C.ink }}
      title={`${need.pieces} pcs, ${Math.round(need.sf)} SF incl. ${need.coats > 1 ? `${need.coats} coats and ` : ""}15% waste`}>
      {g(need.gallons)} gal {name}
      {row ? ` · ${g(row.onHand)} on hand${short ? `, SHORT ${g(-row.left)}` : `, ${g(row.left)} left after open orders`}` : ""}
    </span>
  );
}

// Home screen alerts can be closed one at a time (Ero, Dec 9). Each alert's
// key includes its numbers, so one that gets worse (shorter, lower) comes
// back. Closed alerts are remembered on this device only.
const DISMISS_KEY = "gnws-dismissed-alerts-v1";
function useDismissed() {
  const [ids, setIds] = useState(() => {
    try { return JSON.parse(localStorage.getItem(DISMISS_KEY) || "[]"); } catch { return []; }
  });
  const save = (next) => {
    const trimmed = next.slice(-300);
    setIds(trimmed);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(trimmed)); } catch { /* private window: just this visit */ }
  };
  return {
    isOff: (k) => ids.includes(k),
    dismiss: (k) => !ids.includes(k) && save([...ids, k]),
    restore: (keys) => save(ids.filter((k) => !keys.includes(k))),
  };
}
function CloseX({ onClick, title = "Close this alert" }) {
  return (
    <button
      onClick={(e) => { e.stopPropagation(); onClick(); }} title={title} aria-label={title}
      className="shrink-0 rounded-sm px-1.5 py-1 hover:bg-black/20"
      style={{ color: "#fff", lineHeight: 0 }}
    >
      <X size={16} />
    </button>
  );
}
function HiddenNote({ keys, restore }) {
  if (!keys.length) return null;
  return (
    <button onClick={() => restore(keys)} className="text-xs underline mb-4 block" style={{ color: C.faint, fontFamily: MONO }}>
      {keys.length} closed alert{keys.length === 1 ? "" : "s"} hidden · show again
    </button>
  );
}

// Paint that won't cover the open orders, or that open orders will drag
// down to its reorder point. Same check the morning Slack alert runs.
function PaintAlert({ workOrders, products, goTab, dismissed }) {
  const all = lowStock(workOrders, products);
  const keyOf = (r) => `paint:${r.paint.id}:${Math.round(r.left * 10)}`;
  const unknownKey = `paint-unknown:${all.unknown.map((n) => `${n.wo.id}-${n.line.id}`).sort().join(",")}`;
  const paint = all.paint.filter((r) => !dismissed.isOff(keyOf(r)));
  const unknown = all.unknown.length && !dismissed.isOff(unknownKey) ? all.unknown : [];
  const hidden = [...all.paint.map(keyOf).filter(dismissed.isOff), ...(all.unknown.length && dismissed.isOff(unknownKey) ? [unknownKey] : [])];
  if (!paint.length && !unknown.length) return <HiddenNote keys={hidden} restore={dismissed.restore} />;
  const shortAny = paint.some((r) => r.short);
  const g = (n) => Math.round(n * 10) / 10;
  return (
    <div className="rounded-sm p-4 mb-5" style={{ background: shortAny ? C.redwood : C.gold, color: "#fff" }}>
      <div className="flex items-center gap-2" style={{ fontWeight: 900, fontSize: 17 }}>
        <AlertTriangle size={20} /> {shortAny ? "Not enough paint for open orders" : "Paint running low"}
      </div>
      <div className="mt-2 space-y-1 text-sm">
        {paint.map((r) => (
          <div key={r.paint.id} className="flex items-start justify-between gap-2" style={{ fontFamily: MONO }}>
            <div>
              <strong>{r.paint.name.replace(/^Graphene Stone\s*[^\w]*\s*/i, "")}</strong>:{" "}
              {r.short
                ? `need ${g(r.need)} gal for open orders, have ${g(r.onHand)} (short ${g(-r.left)})`
                : `${g(r.left)} gal left after open orders${r.need > 0 ? ` (${g(r.need)} committed)` : ""}, reorder at ${g(r.reorderAt)}`}
            </div>
            <CloseX onClick={() => dismissed.dismiss(keyOf(r))} />
          </div>
        ))}
        {unknown.length > 0 && (
          <div className="flex items-start justify-between gap-2" style={{ fontFamily: MONO }}>
            <div>{unknown.length} painted line{unknown.length === 1 ? "" : "s"} with no paint picked: {[...new Set(unknown.map((n) => n.wo.number))].join(", ")}</div>
            <CloseX onClick={() => dismissed.dismiss(unknownKey)} />
          </div>
        )}
      </div>
      <button onClick={() => goTab("inventory")} className="mt-2 underline text-sm" style={{ color: "#fff" }}>Open inventory</button>
      <HiddenNote keys={hidden} restore={dismissed.restore} />
    </div>
  );
}

function Dashboard({ workOrders, products, sortLog, onOpenWO, goTab, whoWorking, customerUpdates, customers, sender, onCustomerUpdate }) {
  const byStatus = STATUS_FLOW.reduce((acc, s) => ({ ...acc, [s]: workOrders.filter((w) => w.status === s).length }), {});
  const todaysSorts = sortLog.filter((s) => s.date === today());
  const [reorderKind, setReorderKind] = useState(null); // "wood" | "nonwood" | null

  // Monday-start, so "this week" resets the same day the shop week does.
  const weekBegin = weekStart(today());
  const inThisWeek = (d) => !!d && d >= weekBegin && d <= today();

  // Shipped is a one-way door (a work order never leaves "shipped"), so a
  // plain count of it is really a lifetime total. shippedAt is the real
  // timestamp; orders older than that field fall back to their planned
  // ship date.
  const shippedThisWeek = workOrders.filter((w) => w.status === "shipped" && inThisWeek(w.shippedAt ? localDay(w.shippedAt) : (w.shipDate || null))).length;

  // The one thing that actually stops a work order: a line that needs
  // more of a product than is on hand, where the raw stock behind it
  // (sourceBoardSku, the board that mills into it) can't cover the gap
  // either. Only checked against orders still being worked — packed and
  // shipped ones already have their material. A line marked done already
  // got what it needed, so it's skipped too.
  const woShortages = workOrders
    .filter((w) => ACTIVE_WO_STATUSES.includes(w.status))
    .flatMap((w) => (w.lines || [])
      .filter((l) => !l.done && l.productId)
      .map((l) => {
        const p = products.find((x) => x.id === l.productId);
        const needSF = Number(l.qtySF) || 0;
        if (!p || needSF <= 0 || !hasSF(p)) return null;
        const haveSF = convertQty(p, p.onHand, canonicalUnitFor(p), "sf");
        const gapSF = needSF - haveSF;
        if (gapSF <= 0) return null;
        const raw = findRawSource(p, products);
        const rawCapacitySF = raw ? convertQty(p, raw.onHand, "board", "sf") : 0;
        const shortSF = gapSF - rawCapacitySF;
        if (shortSF <= 0) return null;
        return { wo: w, product: p, raw, needSF, haveSF, rawCapacitySF, shortSF, line: l };
      })
      .filter(Boolean));

  // Work logs recorded this week (any process step), by whoever logged
  // them — a quick scoreboard, most logs first.
  const logsByPerson = {};
  sortLog.filter((s) => inThisWeek(s.date)).forEach((s) => {
    const name = String(s.by || "").trim() || "Unattributed";
    logsByPerson[name] = (logsByPerson[name] || 0) + 1;
  });
  const dismissed = useDismissed();
  const shortKey = (x) => `short:${x.wo.id}:${x.product.id}:${Math.round(x.shortSF)}`;
  const visibleShortages = woShortages.filter((x) => !dismissed.isOff(shortKey(x)));
  const hiddenShortages = woShortages.map(shortKey).filter(dismissed.isOff);
  const leaderboard = Object.entries(logsByPerson)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  return (
    <div>
      <CustomerUpdatesPanel
        updates={customerUpdates} customers={customers || []} products={products}
        sender={sender} onHandled={onCustomerUpdate} onOpenWO={onOpenWO}
      />
      <PaintAlert workOrders={workOrders} products={products} goTab={goTab} dismissed={dismissed} />
      <HiddenNote keys={visibleShortages.length ? [] : hiddenShortages} restore={dismissed.restore} />
      {visibleShortages.length > 0 && (
        <div className="rounded-sm p-5 mb-5" style={{ background: C.redwood, border: `2px solid ${C.redwoodDark}` }}>
          <div className="flex items-center gap-2">
            <AlertTriangle size={24} color="#fff" style={{ flexShrink: 0 }} />
            <div style={{ fontWeight: 900, fontSize: 19, color: "#fff" }}>
              {visibleShortages.length} work order line{visibleShortages.length === 1 ? "" : "s"} short on material — reorder now
            </div>
          </div>
          <div className="mt-3 space-y-2">
            {visibleShortages.map((x, i) => { const { wo, product, raw, needSF, haveSF, rawCapacitySF, shortSF } = x; return (
              <div
                key={`${wo.id}-${product.id}-${i}`} role="button" tabIndex={0} onClick={() => onOpenWO(wo.id)}
                className="w-full text-left px-3 py-2 rounded-sm hover:opacity-90 transition-opacity flex items-start justify-between gap-2 cursor-pointer"
                style={{ background: "rgba(255,255,255,0.14)", border: "1px solid rgba(255,255,255,0.4)" }}
              >
                <div>
                <div style={{ color: "#fff", fontWeight: 800, fontFamily: MONO }}>
                  {wo.number} · {wo.customerName || "No customer"}
                </div>
                <div style={{ color: "#fff", fontSize: 13, opacity: 0.92 }}>
                  {countsByPiece(product) ? (
                    <>
                      <strong>{product.sku}</strong> — need {pieceText(product, needSF)}, have {num(pieceCounts(product, haveSF).pcs)} pcs on hand
                      {raw ? ` + ${num(rawCapacitySF)} SF worth of ${raw.sku}` : ""}
                      {" "}— short {num(Math.ceil(pieceCounts(product, shortSF).pcs - 0.01))} pcs
                    </>
                  ) : (
                    <>
                      <strong>{product.sku}</strong> — need {num(needSF)} SF, have {num(haveSF)} SF on hand
                      {raw ? ` + ${num(rawCapacitySF)} SF worth of ${raw.sku}` : " (no raw stock linked)"}
                      {" "}— short {num(shortSF)} SF
                    </>
                  )}
                </div>
                </div>
                <CloseX onClick={() => dismissed.dismiss(shortKey(x))} />
              </div>
            ); })}
          </div>
          <HiddenNote keys={hiddenShortages} restore={dismissed.restore} />
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 mb-5">
        {STATUS_FLOW.map((s) => {
          const shipped = s === "shipped";
          return (
            <button
              key={s}
              onClick={() => goTab("orders")}
              className="rounded-sm p-4 text-left hover:shadow-md transition-shadow"
              style={{ background: C.panel, border: `1px solid ${C.kraftDark}`, borderLeft: `4px solid ${STATUS_COLOR[s]}` }}
            >
              <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, letterSpacing: "0.08em" }}>
                {shipped ? "SHIPPED THIS WEEK" : STATUS_LABEL[s].toUpperCase()}
              </div>
              <div style={{ fontSize: 28, fontWeight: 900 }}>{shipped ? shippedThisWeek : byStatus[s]}</div>
            </button>
          );
        })}
      </div>

      <div className="rounded-sm p-4 mb-5" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, letterSpacing: "0.08em", marginBottom: 8 }}>RECORDED WORK LOGS · THIS WEEK</div>
        {leaderboard.length === 0 ? (
          <div className="text-sm" style={{ color: C.faint }}>Nothing logged yet this week.</div>
        ) : (
          <div className="space-y-1">
            {leaderboard.map((row, i) => (
              <div
                key={row.name} className="flex items-center gap-3 px-2 py-1.5 rounded-sm"
                style={{ background: i === 0 ? C.paper : "transparent" }}
              >
                <span style={{ fontFamily: MONO, fontWeight: 900, fontSize: 14, color: C.faint, width: 20 }}>{i + 1}</span>
                <span style={{ fontWeight: 700, flex: 1 }}>{row.name}</span>
                <span style={{ fontFamily: MONO, fontWeight: 800, color: C.ink }}>{row.count}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-sm p-4 mb-5" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, letterSpacing: "0.08em", marginBottom: 8 }}>REORDER</div>
        <div className="text-sm mb-3" style={{ color: C.faint }}>Out of something? Send a purchase request straight to Ero.</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <Btn big onClick={() => setReorderKind("wood")}><Boxes size={16} /> Wood</Btn>
          <Btn big onClick={() => setReorderKind("nonwood")}><Package size={16} /> Non-wood (supplies)</Btn>
        </div>
      </div>

      {reorderKind && (
        <PurchaseRequestModal kind={reorderKind} whoWorking={whoWorking} onClose={() => setReorderKind(null)} />
      )}

      <div className="rounded-sm p-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, letterSpacing: "0.08em", marginBottom: 6 }}>TODAY'S SORTING</div>
        {todaysSorts.length === 0 ? (
          <div className="text-sm" style={{ color: C.faint }}>No sorting logged today.</div>
        ) : (
          <div className="space-y-1">
            {todaysSorts.map((s) => (
              <div key={s.id} className="text-sm flex justify-between">
                <span>{s.batchLabel} · {s.by}</span>
                <span style={{ fontFamily: MONO, color: C.faint }}>{num(s.rawBoards)} bd → sorted</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// A quick "we're out of X" note, emailed to Ero. Opens the device's own
// mail app with the request pre-filled — no account or API key to keep
// working, at the cost of needing a mail app actually set up on it.
function PurchaseRequestModal({ kind, whoWorking, onClose }) {
  const [what, setWhat] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const kindLabel = kind === "wood" ? "Wood" : "Non-wood supplies";

  const send = () => {
    const subject = `Purchase request: ${kindLabel}${what ? ` — ${what}` : ""}`;
    const lines = [
      `What: ${what}`,
      amount ? `How much: ${amount}` : "",
      note ? `Note: ${note}` : "",
      `Requested by: ${whoWorking || "Not set on the dashboard"}`,
      `Sent from the GNWS Ops dashboard, ${new Date().toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}.`,
    ].filter(Boolean);
    // A plain window.location.href navigates the app itself to the mailto
    // link, which some browsers (and this app installed as a PWA) resolve
    // by loading a web mail client right over the app instead of handing
    // off to it. A clicked link with a non-http scheme is treated as a
    // hand-off instead, so the app stays put.
    const url = `mailto:${REORDER_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(lines.join("\n"))}`;
    const a = document.createElement("a");
    a.href = url;
    a.click();
    setSent(true);
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Reorder: {kindLabel}</div>
          <CloseBtn onClose={onClose} />
        </div>

        {sent ? (
          <>
            <div className="text-sm" style={{ color: C.ink }}>
              Your mail app should have opened with this request ready to go — just hit send there.
            </div>
            <div className="mt-4">
              <Btn kind="primary" big onClick={onClose}>Done</Btn>
            </div>
          </>
        ) : (
          <>
            <div className="space-y-3">
              <Field label="What do you need" required>
                <input
                  autoFocus type="text" style={inputStyle} value={what}
                  onChange={(e) => setWhat(e.target.value)}
                  placeholder={kind === "wood" ? "e.g. 6\" x 48\" End Trim, Natural" : "e.g. 16-gauge finish nails"}
                />
              </Field>
              <Field label="How much">
                <input
                  type="text" style={inputStyle} value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="e.g. 2 boxes, or however you'd say it"
                />
              </Field>
              <Field label="Note">
                <input
                  type="text" style={inputStyle} value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Anything else Ero should know"
                />
              </Field>
              <div className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>
                Requested by: {whoWorking || "not set — pick who's working from the menu first"}
              </div>
            </div>
            <div className="mt-4">
              <Btn kind="primary" big disabled={!what.trim()} onClick={send}>
                <Mail size={16} /> Send request
              </Btn>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// The job's name as people say it. Orders from before titles existed often
// had one typed onto the end of the number ("WO-2026-2512-Install 105SF"),
// or typed in place of the number entirely ("320sf 7in brushed tng"), so
// that text stands in until a real title is set. Without it those cards
// all read as just the customer, three "Huasna Wood"s in a row.
function woTitle(wo) {
  const t = (wo.title || "").trim();
  if (t) return t;
  const n = (wo.number || "").trim();
  const m = WO_NUMBER_BASE_RE.exec(n);
  if (!m) return n;
  return m[2] ? m[2].replace(/^[-\s]+/, "").trim() : "";
}
// For pickers: a real title first when there is one, then the number.
const woPickLabel = (w) => `${(w.title || "").trim() ? `${w.title.trim()} · ` : ""}${w.number} · ${w.customerName || "No customer"}`;

// Due out by the end of this week (Sunday), including anything overdue
// that hasn't shipped. Uses the ship date, or ready-by when there's no
// ship date yet.
function woDueThisWeek(wo) {
  if (wo.status === "shipped") return false;
  const due = wo.shipDate || wo.readyByDate;
  if (!due) return false;
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
  const sunday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return due <= sunday;
}

// Urgent star. Lights on its own for anything due out this week, in a
// lighter gold; clicking stars it on purpose, in solid gold, and a star
// set by hand stays lit whatever the dates say.
function WoStar({ wo, onToggle, size = 16 }) {
  const week = woDueThisWeek(wo);
  const lit = !!wo.starred || week;
  const tip = wo.starred ? "Starred as urgent. Click to unstar."
    : week ? "Due out this week, so it's lit on its own. Click to star it as well."
    : "Click to star as urgent";
  return (
    <button
      type="button" draggable={false} title={tip}
      onClick={(e) => { e.stopPropagation(); onToggle(wo.id); }}
      className="shrink-0" style={{ lineHeight: 0, color: lit ? C.gold : C.kraftDark }}
    >
      <Star size={size} fill={wo.starred ? C.gold : week ? "#EAD7A4" : "none"} />
    </button>
  );
}

// Manual order: cards someone has placed keep their spot, and anything
// never placed falls in after them, oldest first, so a new order lands at
// the bottom of the column instead of jumping ahead of what's already
// waiting (Ero, Nov 5). The WO number carries the day and sequence, so it
// breaks ties when two orders have no creation time.
const createdKey = (w) => `${w.createdAt || w.date || ""}|${w.number || ""}`;
const byBoardRank = (a, b) => {
  const A = Number.isFinite(a.rank) ? a.rank : Infinity;
  const B = Number.isFinite(b.rank) ? b.rank : Infinity;
  if (A !== B) return A - B;
  const ca = createdKey(a), cb = createdKey(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
};

// One priority list for the whole shop (Ero, Dec 9): #1 is the job to do
// first no matter what stage it's in. Every job still being worked (open,
// sorting, milling) has a place; once it's packed it's done and drops off
// the list. Jobs nobody has placed yet line up
// after the placed ones by ready date, earliest first, the usual default.
const QUEUE_STATUSES = ["not_started", "sorting", "milling"];
const inQueue = (w) => !w.archived && QUEUE_STATUSES.includes(w.status || "not_started");
function shopQueue(workOrders) {
  const date = (w) => w.readyByDate || w.shipDate || "9999-12-31";
  return (workOrders || []).filter(inQueue).slice().sort((a, b) => {
    const A = Number.isFinite(a.priority) ? a.priority : Infinity;
    const B = Number.isFinite(b.priority) ? b.priority : Infinity;
    if (A !== B) return A - B;
    if (date(a) !== date(b)) return date(a) < date(b) ? -1 : 1;
    const ca = createdKey(a), cb = createdKey(b);
    return ca < cb ? -1 : ca > cb ? 1 : 0;
  }).map((w) => w.id);
}

/* Kanban view of the shop floor: one column per pipeline stage. Tap a
   card, then use its stage arrows to move the job along and its up/down
   buttons to change its place in line. Dragging was turned off Dec 14. Same board the office
   side sees, so both halves of the business describe a job the same way.

   Cards lead with the job title. The WO number stays on each card as a
   hidden element (hovering shows it): it's a filing number, not what
   anyone reads the board by. */
function WorkOrderKanban({ ranked = true, queue = [], onReprioritize, workOrders, products, goals, onOpen, onMove, onToggleStar, shippedCap = SHIPPED_ON_BOARD, shipWarning }) {
  const [draggedId, setDraggedId] = useState(null);
  // Tap a card to pick it up, then drag it or use the stage buttons. Tap
  // it again to open it. A card that isn't picked up never moves, so
  // scrolling past the board can't shuffle the jobs by accident.
  const [selectedId, setSelectedId] = useState(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") setSelectedId(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Straight to another stage, at the bottom of that column.
  const moveTo = (w, status) => {
    if (!status || status === (w.status || "not_started")) return;
    const ids = workOrders.filter((x) => (x.status || "not_started") === status && x.id !== w.id).map((x) => x.id);
    ids.push(w.id);
    onMove(w.id, status, ids);
  };
  // Priority within a stage (Ero, Dec 9): each column is that stage's
  // queue, top to bottom, and the number on a card is its place in line.
  // That's the usual shop-floor dispatch list: every work center works its
  // own queue in order. Up/down nudges a card one place; "by date" sorts a
  // whole column by ready date, earliest (and late) first, the standard
  // starting point before anyone hand-tunes it.
  // Changed Dec 9 to one list for the whole board: the number is the
  // job's place in the shop-wide queue, and up/down trade places with the
  // job just ahead or behind it, whatever stage that one is in.
  const placeOf = (w) => queue.indexOf(w.id);
  const nudge = (w, dir) => {
    const ids = queue.slice();
    const i = ids.indexOf(w.id), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    onReprioritize?.(ids);
  };
  // Where the dragged card would land: which column, and the card it
  // would sit in front of (null means the bottom of that column).
  const [drop, setDrop] = useState(null);

  /* Dragging runs on pointer events, not HTML5 drag and drop. Phones never
     fire drag events, so on a phone the board simply could not be
     reordered at all. Only the card that's been tapped to select it can
     be dragged, by finger or mouse, so the rest of the board scrolls
     freely. Refs, not state, because a drag has to read
     its own position inside listeners that were attached when it started. */
  const stripRef = useRef(null);
  const dragRef = useRef(null);
  const dropRef = useRef(null);
  const clickBlocked = useRef(false);

  const finish = () => { dragRef.current = null; dropRef.current = null; setDraggedId(null); setDrop(null); };
  const aim = (status, beforeId) => {
    dropRef.current = { status, beforeId };
    setDrop((d) => (d && d.status === status && d.beforeId === beforeId ? d : { status, beforeId }));
  };

  const commit = (status, beforeId) => {
    const dragged = dragRef.current?.id || draggedId;
    if (!dragged) return finish();
    const ids = workOrders
      .filter((w) => (w.status || "not_started") === status && w.id !== dragged)
      .map((w) => w.id);
    const at = beforeId ? ids.indexOf(beforeId) : -1;
    ids.splice(at < 0 ? ids.length : at, 0, dragged);
    onMove(dragged, status, ids);
    // Its place in the shop-wide line: in front of the card it was dropped
    // on, or just behind the last job in that column.
    if (QUEUE_STATUSES.includes(status) && queue.includes(dragged)) {
      const q = queue.filter((x) => x !== dragged);
      let k = beforeId ? q.indexOf(beforeId) : -1;
      if (k < 0) {
        const last = ids.filter((x) => x !== dragged && q.includes(x)).map((x) => q.indexOf(x));
        k = last.length ? Math.max(...last) + 1 : q.length;
      }
      q.splice(k, 0, dragged);
      if (q.join() !== queue.join()) onReprioritize?.(q);
    }
    finish();
  };

  // What's under the finger: a card (in front of it or after it, by which
  // half) or the empty part of a column.
  const aimAt = (x, y) => {
    const dragged = dragRef.current?.id;
    const under = document.elementFromPoint(x, y);
    const card = under?.closest?.("[data-wo-card]");
    if (card && card.dataset.woCard !== dragged) {
      const status = card.dataset.woStatus;
      const ids = workOrders
        .filter((w) => (w.status || "not_started") === status && w.id !== dragged)
        .map((w) => w.id);
      const r = card.getBoundingClientRect();
      const i = ids.indexOf(card.dataset.woCard);
      aim(status, y > r.top + r.height / 2 ? (ids[i + 1] ?? null) : card.dataset.woCard);
      return;
    }
    const colEl = under?.closest?.("[data-wo-col]");
    if (colEl) aim(colEl.dataset.woCol, null);
  };

  // Hold a card near the edge and the columns come to you, so a job can
  // change stage without letting go of it.
  const edgeScroll = (x) => {
    const s = stripRef.current;
    if (!s) return;
    const r = s.getBoundingClientRect();
    if (x > r.right - 56) s.scrollLeft += 16;
    else if (x < r.left + 56) s.scrollLeft -= 16;
  };

  const unlisten = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerCancel);
  };
  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) return;
    // A mouse press only becomes a drag once it moves, so a plain click
    // still opens the job.
    if (!d.armed) {
      if (Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) < 6) return;
      d.armed = true;
      setDraggedId(d.id);
    }
    e.preventDefault();
    aimAt(e.clientX, e.clientY);
    edgeScroll(e.clientX);
  }
  function onPointerUp() {
    const d = dragRef.current;
    const target = dropRef.current;
    unlisten();
    if (d?.armed && target) { clickBlocked.current = true; commit(target.status, target.beforeId); }
    else finish();
  }
  function onPointerCancel() { unlisten(); finish(); }

  const startDrag = (e, w) => {
    // Only the picked-up card drags. Everything else scrolls or selects.
    if (selectedId !== w.id) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target?.closest?.("button, select")) return;
    // A press only becomes a drag once it moves, so a tap still opens it.
    dragRef.current = { id: w.id, x: e.clientX, y: e.clientY, armed: false };
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
  };

  return (
    // relative: makes the strip the box its cards' hidden screen-reader
    // labels (absolutely positioned) belong to. Without it they escape the
    // sideways scroll and stretch the whole page past the phone's width,
    // which made phones zoom the app out to a third of the screen.
    <div ref={stripRef} className="relative flex gap-3 overflow-x-auto pb-2"
      onClick={(e) => { if (!e.target.closest?.("[data-wo-card]")) setSelectedId(null); }}>
      {STATUS_FLOW.map((status) => {
        const all = workOrders.filter((w) => (w.status || "not_started") === status);
        // Shipped reads newest first, whatever the board's sort, so the job
        // that just went out lands on top. Active shows only the last 12.
        const col = status === "shipped"
          ? all.slice().sort((a, b) => (woShippedOn(b) || 0) - (woShippedOn(a) || 0)).slice(0, shippedCap)
          : all;
        const moreShipped = status === "shipped" ? all.length - col.length : 0;
        const others = col.filter((w) => w.id !== draggedId);
        const isOver = drop?.status === status;
        const color = STATUS_COLOR[status];
        return (
          <div
            key={status}
            data-wo-col={status}
            className="rounded-sm shrink-0"
            style={{
              width: 240, minHeight: 240,
              background: isOver ? "#fffaf0" : C.panel,
              border: `1px solid ${isOver ? STATUS_COLOR[status] : C.kraftDark}`,
              borderTop: `4px solid ${STATUS_COLOR[status]}`,
            }}
          >
            <div className="px-3 py-2 flex items-center justify-between" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <span style={{ fontFamily: MONO, fontSize: 11, letterSpacing: "0.06em", color: C.faint }}>
                {STATUS_LABEL[status].toUpperCase()}
              </span>
              <span className="flex items-center gap-2">
                <span style={{ fontFamily: MONO, fontSize: 12, fontWeight: 800 }}>{all.length}</span>
              </span>
            </div>
            <div className="p-2 space-y-2">
              {col.length === 0 && <div className="text-center py-4 text-xs" style={{ color: C.faint }}>—</div>}
              {col.map((w) => {
                const late = w.readyByDate && w.readyByDate < today() && status !== "shipped";
                const title = woTitle(w);
                const urgent = !!w.starred || woDueThisWeek(w);
                // The drop line, drawn as a shadow so it never shifts the
                // cards under the pointer while dragging.
                const lineAbove = isOver && draggedId && drop.beforeId === w.id && w.id !== draggedId;
                const lineBelow = isOver && draggedId && drop.beforeId === null && others.length > 0 && w.id === others[others.length - 1].id;
                return (
                  <div
                    key={w.id}
                    data-wo-card={w.id}
                    data-wo-status={status}
                    title={w.number}
                    // No dragging on the board (Ero, Dec 14): too easy to move a
                    // job by accident. Stage arrows and up/down do it instead.
                    onClick={() => {
                      // The click that ends a drag shouldn't also open the job.
                      if (clickBlocked.current) { clickBlocked.current = false; return; }
                      if (selectedId === w.id) onOpen(w.id);
                      else setSelectedId(w.id);
                    }}
                    className="rounded-sm px-2.5 py-2"
                    style={{
                      background: selectedId === w.id ? "#fffaf0" : C.paper,
                      border: selectedId === w.id ? `2px solid ${C.ink}` : `1px solid ${urgent ? C.gold : C.kraft}`,
                      cursor: "pointer",
                      opacity: draggedId === w.id ? 0.4 : 1,
                      boxShadow: lineAbove ? `0 -5px 0 -2px ${color}` : lineBelow ? `0 5px 0 -2px ${color}` : "none",
                    }}
                  >
                    <span className="sr-only">{w.number}</span>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-1.5">
                        {ranked && placeOf(w) >= 0 && (
                          <span title={`Number ${placeOf(w) + 1} in the shop`}
                            className="shrink-0 rounded-full flex items-center justify-center"
                            style={{ minWidth: 22, height: 22, padding: "0 4px", marginTop: -2, fontFamily: MONO, fontSize: 11, fontWeight: 900, background: placeOf(w) < 3 ? C.redwood : "transparent", color: placeOf(w) < 3 ? "#fff" : C.ink, border: `1.5px solid ${placeOf(w) < 3 ? C.redwood : C.kraftDark}` }}>
                            {placeOf(w) + 1}
                          </span>
                        )}
                        <div style={{ fontWeight: 800, fontSize: 13, lineHeight: 1.25 }}>{title || w.customerName || "Untitled job"}</div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <WoStar wo={w} onToggle={onToggleStar} size={15} />
                      </div>
                    </div>
                    {title && <div className="mt-0.5" style={{ fontSize: 12, color: C.faint }}>{w.customerName || "No customer"}</div>}
                    {isDropShip(w) && <DropShipTag wo={w} customer={{ company: w.customerName }} />}
                    <div className="mt-1" style={{ fontFamily: MONO, fontSize: 11, fontWeight: late ? 800 : 400, color: late ? C.redwood : C.ink }}>
                      {late ? "\u26a0 " : ""}{w.readyByDate ? `ready ${w.readyByDate}` : "no ready date"}
                    </div>
                    {woLineSummary(w, products, 2) && (
                      <div className="mt-1" style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint, lineHeight: 1.45 }}>
                        {woLineSummary(w, products, 2)}
                      </div>
                    )}
                    {tracksUnits(w, products) && (() => {
                      const pr = unitProgress(w, products);
                      return (
                        <div className="mt-1.5 flex items-center gap-1.5" title={`${num(pr.done, pr.done % 1 ? 1 : 0)} of ${pr.total} units built`}>
                          <UnitTruck cells={pr.cells} height={30} maxWidth={180} />
                          <span style={{ fontFamily: MONO, fontSize: 10.5, fontWeight: 800, color: pr.done >= pr.total ? C.gold : C.ink }}>{num(pr.done, pr.done % 1 ? 1 : 0)}/{pr.total}</span>
                        </div>
                      );
                    })()}
                    <AssigneeTags names={w.assignees} />
                    <ClockBadge wo={w} goals={goals} />
                    {/* Packed and ready is when someone reaches for a label,
                        so the warning sits right on the card. */}
                    {shipWarning?.(w) && (
                      <div className="mt-1 px-1.5 py-0.5 rounded-sm" style={{ background: C.redwood, color: "#fff", fontFamily: MONO, fontSize: 10, fontWeight: 800 }}>
                        {/labels/.test(shipWarning(w)) ? "WAITING ON LABELS" : "NO SHIP-TO ADDRESS"}
                      </div>
                    )}
                    {selectedId === w.id && (() => {
                      const at = STATUS_FLOW.indexOf(status);
                      const prev = STATUS_FLOW[at - 1], next = STATUS_FLOW[at + 1];
                      const stop = (e) => e.stopPropagation();
                      return (
                        <div className="mt-2 pt-2 space-y-1.5" style={{ borderTop: `1px solid ${C.kraft}` }} onClick={stop} onPointerDown={stop}>
                          <div className="flex items-center gap-1">
                            <button type="button" disabled={!prev} onClick={() => moveTo(w, prev)} title={prev ? `Move to ${STATUS_LABEL[prev]}` : ""}
                              className="px-2 py-1 rounded-sm" style={{ border: `1px solid ${C.kraftDark}`, opacity: prev ? 1 : 0.3, lineHeight: 0 }}>
                              <ChevronLeft size={14} />
                            </button>
                            <select value={status} onChange={(e) => moveTo(w, e.target.value)}
                              style={{ ...inputStyle, padding: "4px 6px", fontSize: 12, flex: 1, minWidth: 0 }}>
                              {STATUS_FLOW.map((st) => <option key={st} value={st}>{STATUS_LABEL[st]}</option>)}
                            </select>
                            <button type="button" disabled={!next} onClick={() => moveTo(w, next)} title={next ? `Move to ${STATUS_LABEL[next]}` : ""}
                              className="px-2 py-1 rounded-sm" style={{ border: `1px solid ${C.kraftDark}`, opacity: next ? 1 : 0.3, lineHeight: 0 }}>
                              <ChevronRight size={14} />
                            </button>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            {ranked && QUEUE_STATUSES.includes(status) ? (
                              <span className="flex items-center gap-1">
                                <button type="button" disabled={placeOf(w) <= 0} onClick={() => nudge(w, -1)} title="Do this one sooner"
                                  className="px-2 py-1 rounded-sm" style={{ border: `1px solid ${C.kraftDark}`, opacity: placeOf(w) <= 0 ? 0.3 : 1, lineHeight: 0 }}>
                                  <ChevronUp size={14} />
                                </button>
                                <button type="button" disabled={placeOf(w) >= queue.length - 1} onClick={() => nudge(w, 1)} title="Do this one later"
                                  className="px-2 py-1 rounded-sm" style={{ border: `1px solid ${C.kraftDark}`, opacity: placeOf(w) >= queue.length - 1 ? 0.3 : 1, lineHeight: 0 }}>
                                  <ChevronDown size={14} />
                                </button>
                              </span>
                            ) : <span />}
                            <button type="button" onClick={() => onOpen(w.id)} className="px-2 py-1 rounded-sm text-xs"
                              style={{ fontFamily: MONO, background: C.ink, color: "#fff" }}>Open</button>
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
              {moreShipped > 0 && (
                <div className="text-center py-2 text-xs" style={{ fontFamily: MONO, color: C.faint }}>
                  + {moreShipped} older shipped. Pick All to see them.
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// What a work order is actually for, in one line — the SKUs on it rather
// than "3 lines", which says nothing when you're deciding what to run next.
function woLineSummary(wo, products, max = 3) {
  const lines = wo.lines || [];
  if (!lines.length) return "";
  const parts = lines.map((l) => {
    const p = products?.find((x) => x.id === l.productId);
    const label = p?.sku || (l.desc || "").trim() || "—";
    const qty = Number(l.qtySF) || 0;
    if (isService(p)) return qty ? `${label} × ${fmtConv(qty)}` : label;
    // A line typed in by hand with no product (samples, one-offs) counted
    // in pieces reads as pieces, not square feet.
    if (!p && l.displayUnit === "ea") return qty ? `${label} × ${fmtConv(qty)}` : label;
    if (!qty) return label;
    if (countsByPiece(p)) {
      const c = lineCounts(p, qty);
      return `${label} ${pieceText(p, qty)}${c?.boxes ? `, ${c.boxes} bx` : ""}`;
    }
    // Sold by the unit: say units and boards in round numbers, since
    // 999.9 SF is really one unit of 300 boards.
    const sfPerUnit = (Number(p?.sfPerBoard) || 0) * (Number(p?.boardsPerUnit) || 0);
    if (l.displayUnit === "pallet" && sfPerUnit > 0) {
      const units = Math.round((qty / sfPerUnit) * 10) / 10;
      const boards = Math.round(qty / Number(p.sfPerBoard));
      return `${label} ${fmtConv(units)} unit${units === 1 ? "" : "s"} (${boards.toLocaleString()} boards, ${(Math.round(qty / 10) * 10).toLocaleString()} SF)`;
    }
    // "SHP-748-NAT 100 SF (45 planks, 3 bx)": the counts the crew pulls by.
    const c = lineCounts(p, qty);
    const extra = [
      c?.pieces ? `${Math.ceil(c.pieces - 1e-9)} ${unitLabel(c.piece)}` : "",
      c?.boxes ? `${c.boxes} bx` : "",
    ].filter(Boolean).join(", ");
    return `${label} ${fmtConv(qty)} SF${extra ? ` (${extra})` : ""}`;
  });
  const head = parts.slice(0, max).join(" · ");
  return parts.length > max ? `${head} +${parts.length - max} more` : head;
}

// Undated orders sort to the bottom rather than the top: an empty string
// sorts before every real date, which would have parked everything with
// no ready date ahead of the job shipping tomorrow.
const byReadyDate = (a, b) => {
  const A = a.readyByDate || "", B = b.readyByDate || "";
  if (!A && !B) { const ca = createdKey(a), cb = createdKey(b); return ca < cb ? -1 : ca > cb ? 1 : 0; }
  if (!A) return 1;
  if (!B) return -1;
  if (A !== B) return A < B ? -1 : 1;
  // Same day: the one that came in first stays first.
  const ca = createdKey(a), cb = createdKey(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
};

function WorkOrderBoard({ workOrders, customers, products, goals, onOpen, onNew, onImport, onPushThrough, onMove, onToggleStar, onReprioritize }) {
  const [filter, setFilter] = useState("active");
  // Board is what the floor actually reads — the pipeline, not a wall of
  // cards. The choice sticks so switching to Cards isn't undone on reload.
  const [view, _setView] = useState(() => {
    try { return localStorage.getItem("gnws-nav-woview") || "board"; } catch { return "board"; }
  });
  const setView = (v) => { _setView(v); try { localStorage.setItem("gnws-nav-woview", v); } catch { /* private browsing */ } };
  // Sort sticks like the view does. Dragging a card into place switches to
  // Manual, since any other sort would snap it straight back out.
  // Manual is the default: the board reads as the line of jobs in the order
  // they came in or were dragged into, with new orders joining the bottom.
  // Sorting by ready date put every new web order (ready tomorrow) on top.
  // The key changed on Nov 5 so every device starts over on Manual.
  const [sort, _setSort] = useState(() => {
    try { return localStorage.getItem("gnws-nav-wosort-v2") || "manual"; } catch { return "manual"; }
  });
  const setSort = (s) => { _setSort(s); try { localStorage.setItem("gnws-nav-wosort-v2", s); } catch { /* private browsing */ } };

  const archivedCount = workOrders.filter((w) => w.archived).length;
  const shown = workOrders
    // Archived orders are off the board unless you go looking for them.
    .filter((w) => (filter === "archived" ? !!w.archived : !w.archived))
    // Active keeps orders shipped in the last 10 days alongside open ones.
    .filter((w) => (filter === "active" ? w.status !== "shipped" || shippedRecently(w) : true))
    .slice()
    .sort(sort === "ready" ? byReadyDate
      : sort === "manual" ? ((q) => (a, b) => (q.indexOf(a.id) + 1 || Infinity) - (q.indexOf(b.id) + 1 || Infinity) || byBoardRank(a, b))(shopQueue(workOrders))
      : sort === "number" ? (a, b) => String(b.number || "").localeCompare(String(a.number || ""))
      : (a, b) => String(b.date || "").localeCompare(String(a.date || "")));

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <Btn kind="primary" onClick={onNew}><Plus size={14} /> New work order</Btn>
        {onImport && <Btn onClick={onImport}><FileText size={14} /> Paste / import order</Btn>}
        {[["active", "Active"], ["all", "All"], ["archived", `Archived${archivedCount ? ` (${archivedCount})` : ""}`]].map(([id, label]) => (
          <button
            key={id} onClick={() => setFilter(id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: filter === id ? C.ink : "transparent", color: filter === id ? "#fff" : C.faint, border: `1px solid ${filter === id ? C.ink : C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
        <span className="text-xs ml-2" style={{ fontFamily: MONO, color: C.faint }}>sort</span>
        {[["ready", "Ready by"], ["manual", "Manual"], ["number", "Number"], ["date", "Created"]].map(([id, label]) => (
          <button
            key={id} onClick={() => setSort(id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: sort === id ? C.moss : "transparent", color: sort === id ? "#fff" : C.faint, border: `1px solid ${sort === id ? C.moss : C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
        <div className="flex rounded-sm overflow-hidden ml-auto" style={{ border: `1px solid ${C.kraftDark}` }}>
          {[["cards", "Cards"], ["board", "Board"]].map(([id, label]) => (
            <button
              key={id} onClick={() => setView(id)}
              className="px-3 py-1.5 text-xs"
              style={{ fontFamily: MONO, background: view === id ? C.ink : "transparent", color: view === id ? "#fff" : C.faint }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {view === "board" && sort === "manual" && (
        <div className="flex items-center gap-2 mb-2" style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
          <span>Numbers are the order to work every job in, 1 first, until it's packed.</span>
          <button type="button" className="underline" title="Line up every open job by ready date, earliest first. Then nudge the few that need to jump."
            onClick={() => onReprioritize(workOrders.filter(inQueue).slice().sort((a, b) => {
              const da = a.readyByDate || a.shipDate || "9999", db = b.readyByDate || b.shipDate || "9999";
              if (da !== db) return da < db ? -1 : 1;
              return (b.starred ? 1 : 0) - (a.starred ? 1 : 0);
            }).map((w) => w.id))}>
            Re-number all by ready date
          </button>
        </div>
      )}
      {view === "board" && (
        <WorkOrderKanban ranked={sort === "manual"} queue={shopQueue(workOrders)}
          onReprioritize={(ids) => { onReprioritize(ids); setSort("manual"); }}
          workOrders={shown} products={products} goals={goals} onOpen={onOpen} onToggleStar={onToggleStar}
          shippedCap={filter === "active" ? SHIPPED_ON_BOARD : Infinity}
          shipWarning={(w) => (w.status === "packed" || w.status === "milling" ? shipBlock(w, customers.find((c) => c.id === w.customerId)) : "")}
          onMove={(id, status, ids) => { onMove(id, status, ids); setSort("manual"); }}
        />
      )}

      {view === "cards" && (shown.length === 0 ? (
        <div className="rounded-sm p-10 text-center" style={{ background: C.panel, border: `1px dashed ${C.kraftDark}` }}>
          <div style={{ fontWeight: 800, fontSize: 18 }}>No work orders</div>
          <div className="mt-1 mb-4 text-sm" style={{ color: C.faint }}>Create one to get the crew started.</div>
          <Btn kind="primary" onClick={onNew}><Plus size={14} /> New work order</Btn>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((w) => (
            <div
              key={w.id}
              className="text-left rounded-sm p-4 hover:shadow-md transition-shadow"
              style={{ background: C.panel, border: `1px solid ${C.kraftDark}`, borderLeft: `4px solid ${STATUS_COLOR[w.status]}` }}
            >
              <div className="flex justify-between items-start gap-2">
                <button onClick={() => onOpen(w.id)} className="text-left" style={{ fontWeight: 800, fontSize: 15, lineHeight: 1.25 }}>
                  {woTitle(w) || w.customerName || "Untitled job"}
                </button>
                <div className="flex items-center gap-2 shrink-0">
                  <WoStar wo={w} onToggle={onToggleStar} />
                  <span className="px-2 py-0.5 rounded-sm text-xs font-bold" style={{ background: STATUS_COLOR[w.status], color: "#fff", fontFamily: MONO }}>
                    {STATUS_LABEL[w.status] || w.status}
                  </span>
                </div>
              </div>
              <button onClick={() => onOpen(w.id)} className="text-left w-full">
                <div className="mt-0.5" style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{w.number}</div>
                {woTitle(w) && <div className="mt-1 text-sm" style={{ color: C.faint }}>{w.customerName || "No customer"}</div>}
                {isDropShip(w) && <DropShipTag wo={w} customer={{ company: w.customerName }} />}
                {(() => {
                  const late = w.readyByDate && w.readyByDate < today() && w.status !== "shipped";
                  return (
                    <div className="mt-1.5 text-xs" style={{ fontFamily: MONO, fontWeight: late ? 800 : 400, color: late ? C.redwood : C.ink }}>
                      {late ? "⚠ " : ""}{w.readyByDate ? `ready ${w.readyByDate}` : "no ready date"}
                    </div>
                  );
                })()}
                {woLineSummary(w, products) && (
                  <div className="mt-1.5 text-xs" style={{ fontFamily: MONO, color: C.faint, lineHeight: 1.5 }}>
                    {woLineSummary(w, products)}
                  </div>
                )}
                <div className="mt-1.5 text-xs" style={{ fontFamily: MONO, color: C.faint }}>{w.lines?.length || 0} line{(w.lines?.length || 0) === 1 ? "" : "s"} · {w.date}</div>
                <AssigneeTags names={w.assignees} />
                <ClockBadge wo={w} goals={goals} />
              </button>

            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/* A number box that lets you type freely ("4", "4.", "4.5") and only
   hands the number back as you go, so typing in one count doesn't get
   fought by the others rewriting it on every keystroke. */
function CountField({ value, onCommit, width = 76, label }) {
  const [draft, setDraft] = useState(null);
  const shown = draft ?? (value === "" || value == null ? "" : String(value));
  return (
    <label className="flex items-center gap-1" style={{ fontFamily: MONO, fontSize: 11.5 }}>
      <input
        type="number" inputMode="decimal" min="0"
        style={{ ...inputStyle, width, padding: "5px 6px", textAlign: "right", fontFamily: MONO, fontSize: 12.5 }}
        value={shown}
        onFocus={() => setDraft(shown)}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value !== "" && Number.isFinite(n) && n >= 0) onCommit(n);
        }}
        onBlur={() => setDraft(null)}
      />
      <span style={{ color: C.faint }}>{label}</span>
    </label>
  );
}

/* How many pieces and boxes a line's square feet works out to. Pieces are
   planks when the SKU knows its plank size, otherwise boards. Only counts
   the SKU can actually prove: no box conversion, no box count. */
function lineCounts(product, qtySF) {
  if (!product || !hasSF(product)) return null;
  const sf = Number(qtySF) || 0;
  const piece = unitReaches(product, "plank", "sf") ? "plank" : unitReaches(product, "board", "sf") ? "board" : null;
  const sfPerPiece = piece ? convertQty(product, 1, piece, "sf") : null;
  const sfPerBox = unitReaches(product, "sf", "box") ? convertQty(product, 1, "box", "sf") : null;
  const perBox = piece && sfPerBox ? convertQty(product, 1, "box", piece) : null;
  return {
    sf, piece, sfPerPiece, sfPerBox, perBox,
    pieces: sfPerPiece ? sf / sfPerPiece : null,
    boxes: sfPerBox ? (sf > 0 ? Math.max(1, Math.ceil(sf / sfPerBox - 1e-9)) : 0) : null,
  };
}
const roundCount = (n) => (n == null ? "" : Math.round(n * 10) / 10);

/* The square feet, pieces and boxes on a work order line, all editable:
   change any one and the other two follow (Ero, Nov 16). Square feet is
   what's stored; pieces and boxes are worked out from the SKU's sizes.
   Typing a box count means full boxes, so it sets the square feet to
   exactly that many boxes' worth. */
function LineMath({ product, qtySF, products, onChange, displayUnit, onDisplayUnitChange }) {
  const c = lineCounts(product, qtySF);
  if (!c) return null;
  // Units beyond these three (pallets, say) still get their own box.
  const extraUnits = unitsFor(product).filter((u) => !["sf", "plank", "board", "box"].includes(u) && unitReaches(product, u, "sf"));
  const allUnits = unitsFor(product);
  const set = (sf) => onChange?.(Math.round(sf * 100) / 100);
  const box = products?.find((x) => x.id === product.boxProductId);
  const last = c.perBox && c.boxes ? Math.round((c.pieces - (c.boxes - 1) * c.perBox) * 10) / 10 : null;
  const each = [];
  const byPiece = countsByPiece(product);
  const pieceWord = byPiece ? "pcs" : unitLabel(c.piece);
  const linFt = byPiece ? pieceCounts(product, c.sf).linFt : null;
  if (c.sfPerPiece && !byPiece) each.push(`1 ${c.piece} = ${fmtConv(c.sfPerPiece)} SF`);
  if (byPiece && Number(product.lengthIn)) each.push(`1 piece = ${fmtConv(Number(product.lengthIn))} in long`);
  if (c.perBox) each.push(`${fmtConv(c.perBox)} ${pieceWord} per box${box ? ` (${box.sku})` : ""}`);
  if (c.boxes > 1 && last != null && last < c.perBox) each.push(`last box ${fmtConv(last)}`);
  return (
    <div className="mt-1.5 px-2 py-1.5 rounded-sm" style={{ background: "#F3F5F0", border: `1px solid ${C.kraft}` }}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {/* Ordered by the unit, square feet reads as a round number:
            one unit of 300 boards is 1,000 SF, not 999.9. */}
        {!byPiece && <CountField value={displayUnit === "pallet" ? Math.round(c.sf) : roundCount(c.sf)} label="SF" onCommit={(n) => set(n)} />}
        {c.sfPerPiece && (
          <CountField value={roundCount(c.pieces)} label={pieceWord} onCommit={(n) => set(n * c.sfPerPiece)} />
        )}
        {byPiece && linFt != null && (
          <CountField value={Math.round(linFt)} width={70} label="lin ft" onCommit={(n) => set((n * 12 / Number(product.lengthIn)) * c.sfPerPiece)} />
        )}
        {c.sfPerBox && (
          <CountField value={c.boxes} width={60} label={c.boxes === 1 ? "box" : "boxes"} onCommit={(n) => set(Math.round(n) * c.sfPerBox)} />
        )}
        {extraUnits.map((u) => {
          const per = convertQty(product, 1, u, "sf");
          return <CountField key={u} value={roundCount(c.sf / per)} width={60} label={unitLabel(u)} onCommit={(n) => set(n * per)} />;
        })}
        {onDisplayUnitChange && allUnits.length > 1 && (
          <label className="flex items-center gap-1" style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint }} title="Which count the order and its paperwork show">
            order in
            <select value={displayUnit || "sf"} onChange={(e) => onDisplayUnitChange(e.target.value)}
              style={{ ...inputStyle, width: "auto", padding: "4px 4px", fontFamily: MONO, fontSize: 11 }}>
              {allUnits.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
            </select>
          </label>
        )}
      </div>
      {each.length > 0 && (
        <div style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint, marginTop: 4 }}>{each.join("   ·   ")}</div>
      )}
      {!c.sfPerBox && (
        <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, marginTop: 2 }}>
          set boards-per-box on {product.sku} to get box counts
        </div>
      )}
    </div>
  );
}

// One-line summary of a spec, for collapsed headers and the printed sheet.
const specSummary = (spec) => {
  if (!spec) return "";
  return [
    spec.minSize && `min ${spec.minSize}`,
    spec.maxSize && `max ${spec.maxSize}`,
    spec.paintTolerance,
    spec.knotTolerance,
    spec.notes,
  ].filter(Boolean).join(" · ");
};

// Shrinks a phone photo (several MB straight off the camera) to a JPEG
// canvas. Big enough to read grain and color on a phone held up close.
function resizeImageToCanvas(file, maxDim) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas);
      };
      img.onerror = () => reject(new Error("Could not read that image"));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error("Could not read that file"));
    reader.readAsDataURL(file);
  });
}

// Uploads to file storage and keeps just the link on the line. If the
// upload fails (bad shop wifi), falls back to a small copy stored inline
// so the photo still isn't lost.
async function photoFromFile(file) {
  try {
    const canvas = await resizeImageToCanvas(file, 1600);
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    const url = await window.photoStore.upload(blob);
    return { id: uid(), url, addedAt: new Date().toISOString() };
  } catch {
    const canvas = await resizeImageToCanvas(file, 900);
    return { id: uid(), dataUrl: canvas.toDataURL("image/jpeg", 0.82), addedAt: new Date().toISOString() };
  }
}
const photoSrc = (ph) => ph.url || ph.dataUrl;

// Full-screen view of one reference photo. Tap anywhere to close.
function PhotoViewer({ photos, index, onIndex, onClose }) {
  useBackLayer(true, onClose);
  const ph = photos[index];
  if (!ph) return null;
  const many = photos.length > 1;
  const step = (d) => (e) => { e.stopPropagation(); onIndex((index + d + photos.length) % photos.length); };
  return createPortal(
    <div onClick={onClose} className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: "rgba(0,0,0,0.92)" }}>
      <img src={photoSrc(ph)} alt="" style={{ maxWidth: "96vw", maxHeight: "90vh", objectFit: "contain" }} />
      <button onClick={onClose} className="absolute top-3 right-3 rounded-full flex items-center justify-center" style={{ width: 40, height: 40, background: "rgba(255,255,255,0.15)", color: "#fff" }} title="Close">
        <X size={22} />
      </button>
      {many && (
        <>
          <button onClick={step(-1)} className="absolute left-2 rounded-full flex items-center justify-center" style={{ width: 44, height: 44, background: "rgba(255,255,255,0.15)", color: "#fff" }} title="Previous"><ChevronLeft size={26} /></button>
          <button onClick={step(1)} className="absolute right-2 rounded-full flex items-center justify-center" style={{ width: 44, height: 44, background: "rgba(255,255,255,0.15)", color: "#fff" }} title="Next"><ChevronRight size={26} /></button>
          <div className="absolute bottom-4" style={{ fontFamily: MONO, fontSize: 12, color: "#ccc" }}>{index + 1} of {photos.length}</div>
        </>
      )}
    </div>,
    document.body,
  );
}

// A line's reference photos, in their own box so they're seen at a glance
// instead of hiding inside the collapsed spec. With none yet it's just a
// small add button, so it doesn't add noise to every line.
function LinePhotos({ photos, onChange, title = "Reference photos", addLabel = "Add reference photo", removeText = "Remove this reference photo from the line?", by = "", hint = "" }) {
  const [viewing, setViewing] = useState(-1);
  const [busy, setBusy] = useState(0);
  const add = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length) return;
    setBusy(files.length);
    try {
      const added = (await Promise.all(files.map(photoFromFile))).map((ph) => (by ? { ...ph, by } : ph));
      onChange([...(photos || []), ...added]);
    } catch {
      window.alert("Couldn't read that photo. Try another one.");
    } finally {
      setBusy(0);
    }
  };
  const remove = (id) => {
    if (window.confirm(removeText)) onChange(photos.filter((x) => x.id !== id));
  };
  const addTile = (small) => (
    <label
      className="flex items-center justify-center gap-1.5 rounded-sm cursor-pointer"
      style={small
        ? { padding: "4px 10px", border: `1px dashed ${C.kraftDark}`, color: C.faint, fontSize: 12, fontWeight: 700 }
        : { width: 76, height: 76, border: `1px dashed ${C.kraftDark}`, color: C.faint }}
      title={addLabel}
    >
      <Camera size={small ? 14 : 20} />{small && (busy ? `Uploading ${busy}…` : addLabel)}
      <input type="file" accept="image/*" multiple hidden onChange={add} disabled={!!busy} />
    </label>
  );

  if (!photos?.length) return <div className="mt-2 flex">{addTile(true)}</div>;
  return (
    <div className="mt-2 rounded-sm p-2" style={{ background: "#fff", border: `1px solid ${C.kraftDark}` }}>
      <div className="flex items-center gap-1.5 mb-1.5" style={{ fontWeight: 700, fontSize: 12, color: C.ink }}>
        <Camera size={13} /> {title}
        <span style={{ fontWeight: 400, color: C.faint }}>· tap to enlarge</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {photos.map((ph, i) => (
          <div key={ph.id} className="relative" style={{ width: 76, height: 76 }}>
            <button onClick={() => setViewing(i)} className="w-full h-full">
              <img src={photoSrc(ph)} alt="" className="w-full h-full object-cover rounded-sm" style={{ border: `1px solid ${C.kraftDark}` }} />
            </button>
            <button
              onClick={() => remove(ph.id)}
              className="absolute -top-1.5 -right-1.5 rounded-full flex items-center justify-center"
              style={{ width: 20, height: 20, background: C.ink, color: "#fff" }}
              title="Remove photo"
            >
              <X size={12} />
            </button>
          </div>
        ))}
        {busy ? (
          <div className="flex items-center justify-center rounded-sm" style={{ width: 76, height: 76, border: `1px dashed ${C.kraftDark}`, color: C.faint, fontSize: 11 }}>Uploading…</div>
        ) : addTile(false)}
      </div>
      {hint && <div className="mt-1.5 text-xs" style={{ color: C.faint }}>{hint}</div>}
      {viewing >= 0 && <PhotoViewer photos={photos} index={viewing} onIndex={setViewing} onClose={() => setViewing(-1)} />}
    </div>
  );
}

/* ---------------- Start Working (from a work order) ----------------
   Launched from a work order's own screen so the crew never has to
   separately hunt down "which work order is this for" mid-form on the
   Work tab. Two screens — who, then what job(s) — and the actual logging
   happens in the normal Sort/process-step form, just pre-seeded with the
   crew, this work order, and (when a raw source or, for packing, the
   finished product itself is known) a starting guess at what they're
   pulling from. Nothing here is locked; it's a running start, not a cage.

   A linear run — sort, then chop, then rip, all in one sitting on the
   same batch — is checking off more than one job here. Each still becomes
   its own log entry (so per-task rates stay meaningful), but the crew
   only picks crew/job once; App chains straight from one step's form to
   the next instead of dropping back to this screen between them. */
function StartWorkModal({ wo, isRun, products, team, onAddTeamMember, onStart, onClose }) {
  useBackLayer(true, onClose);
  const [crew, setCrew] = useState([]);
  const [screen, setScreen] = useState("who");
  const [selected, setSelected] = useState([]); // job keys, in the order picked
  const [showAll, setShowAll] = useState(false);

  // Every (line, step) combination still open on this order. A line
  // already marked done, or a step already unchecked for it, isn't
  // offered at first. "Show every step" lists the rest too, so one
  // stray untick on the order never locks the crew out of a job.
  const openLines = (wo.lines || []).filter((l) => !l.done);
  const jobsFor = (all) => openLines.flatMap((l) => {
    const p = products.find((x) => x.id === l.productId);
    return PROCESS_STEPS
      .filter((s) => all ? s.id !== "mill" : (l.steps && l.steps[s.id] && !l.stepsDone?.[s.id]))
      .map((s) => ({ key: `${l.id}:${s.id}`, line: l, product: p, step: s }));
  });
  const plannedJobs = jobsFor(false);
  const plannedKeys = new Set(plannedJobs.map((j) => j.key));
  // Loading the truck is one job for the whole order, offered until
  // it ships.
  const loadJob = !isRun && wo.status !== "shipped" && wo.lines?.length ? [{ key: "order:load", line: null, product: null, step: LOAD_STEP, whole: true }] : [];
  if (loadJob.length) plannedKeys.add("order:load");
  const jobs = [...(showAll ? [...plannedJobs, ...jobsFor(true).filter((j) => !plannedKeys.has(j.key))] : plannedJobs), ...loadJob];

  const toggleJob = (key) => setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));

  const startJobs = () => {
    const chosen = selected.map((key) => jobs.find((j) => j.key === key)).filter(Boolean);
    const queue = chosen.map((job) => {
      // Packing pulls already-finished stock, not raw material — everything
      // else is a guess at the raw source behind the finished product.
      // Outbound isn't tracked as its own chain of intermediate SKUs, so
      // every step's best-guess "what comes out" is the line's own finished
      // product — right for the last step before Ship, a starting point to
      // correct otherwise, but always something rather than blank.
      if (job.whole) return { step: job.step.id, crew, workOrderId: wo.id, lineId: "", seedInboundId: "", seedOutboundId: "" };
      const seedInbound = job.step.id === "pack" ? job.product : findRawSource(job.product, products);
      return {
        step: job.step.id, crew, workOrderId: wo.id, lineId: job.line.id,
        seedInboundId: seedInbound?.id || "",
        seedOutboundId: job.product?.id || "",
      };
    });
    onStart(queue);
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-lg mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div>
            <div style={{ fontWeight: 800, fontSize: 16 }}>Start working</div>
            <div style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>{wo.number} · {wo.customerName || "No customer"}</div>
          </div>
          <CloseBtn onClose={onClose} />
        </div>

        {screen === "who" ? (
          <>
            <CrewSelect team={team} crew={crew} onChange={setCrew} onAddMember={onAddTeamMember} />
            <div className="mt-4">
              <Btn kind="primary" big disabled={!crew.length} onClick={() => setScreen("job")}>
                <Play size={16} /> Continue
              </Btn>
              {!crew.length && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick who's working first.</div>}
            </div>
          </>
        ) : (
          <>
            <div className="text-sm mb-3" style={{ color: C.faint }}>
              What are you doing? Check off more than one if it's a straight run — sort, then chop, then rip, all in one sitting.
            </div>
            {jobs.length === 0 ? (
              <div className="text-sm text-center py-6" style={{ color: C.faint }}>
                Nothing left checked off on this order's line items. Tap "Show every step" below to pick one anyway.
              </div>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {jobs.map((job) => {
                  const on = selected.includes(job.key);
                  return (
                    <button
                      key={job.key} onClick={() => toggleJob(job.key)}
                      className="text-left rounded-sm p-3 hover:opacity-85"
                      style={{ background: on ? C.ink : C.paper, color: on ? "#fff" : C.ink, border: `1px solid ${on ? C.ink : C.kraft}` }}
                    >
                      <div style={{ fontWeight: 700 }}>{on ? "✓ " : ""}{job.step.label}</div>
                      <div style={{ fontSize: 12, color: on ? C.kraftDark : C.faint }}>
                        {job.whole ? "Whole order" : job.product?.sku || job.line.desc || "Custom item"}{plannedKeys.has(job.key) ? "" : " · not on the plan"}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
            {openLines.length > 0 && (
              <button onClick={() => setShowAll((v) => !v)} className="mt-3 text-xs underline" style={{ color: C.faint }}>
                {showAll ? "Show only the planned steps" : "Doing a step that isn't listed? Show every step"}
              </button>
            )}
            <div className="mt-4 flex gap-2">
              <Btn onClick={() => setScreen("who")}><ChevronLeft size={14} /> Back</Btn>
              <Btn kind="primary" big disabled={!selected.length} onClick={startJobs}>
                <Play size={16} /> Start the clock{selected.length > 1 ? ` (${selected.length} steps)` : ""}
              </Btn>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- Labor estimate & job clock ----------------
   What a work order should take in man-hours, step by step, and a clock
   running against it. The estimate is square feet on each line times the
   steps checked on that line, divided by how many square feet one person
   gets through in an hour at that step.

   The clock lives on the work order itself, not on a phone, so everyone
   (office included) sees the same running number, and it keeps counting
   if the app is closed: it stores when it started and how many people
   are on it, never a ticking value. */

// Square feet per man-hour for each step, measured on the InStone run
// (31 timed runs on the production travelers, $25/man-hour, 11,040 SF
// shipped). Paint carries the dry/rack time too, since only painted stock
// gets racked and drying has no step of its own. Plane, trim and ship
// weren't broken out on those travelers, so they have no baseline and
// stay out of the total until a rate is set for them in Settings.
const BASELINE_SF_PER_MANHOUR = {
  sorting: 266, chop: 262, metal: 419, rip: 267, resaw: 196,
  mold: 535, brush: 229, paint: 56, distress: 229, pack: 179,
};

function stepSfRate(step, goals) {
  const set = Number(goals?.stepRates?.[step]);
  if (set > 0) return { rate: set, source: "set" };
  const base = BASELINE_SF_PER_MANHOUR[step];
  return base ? { rate: base, source: "baseline" } : { rate: 0, source: "none" };
}

function estimateWorkOrder(wo, goals) {
  const byStep = {};
  let unsized = 0;
  (wo.lines || []).forEach((line) => {
    const steps = PROCESS_STEPS.filter((s) => line.steps?.[s.id] && s.id !== "mill");
    if (!steps.length) return;
    const sf = Number(line.qtySF) || 0;
    if (!sf) { unsized += 1; return; }
    steps.forEach((s) => {
      if (!byStep[s.id]) byStep[s.id] = { step: s.id, label: s.label, sf: 0, hours: 0, ...stepSfRate(s.id, goals) };
      byStep[s.id].sf += sf;
      if (byStep[s.id].rate > 0) byStep[s.id].hours += sf / byStep[s.id].rate;
    });
  });
  const rows = PROCESS_STEPS.map((s) => byStep[s.id]).filter(Boolean);
  return { rows, hours: rows.reduce((a, r) => a + r.hours, 0), missing: rows.filter((r) => !r.rate), unsized };
}

// Banked man-seconds plus the running stretch times the headcount on it.
function clockManSeconds(clock, now = Date.now()) {
  const banked = Number(clock?.bankedManSec) || 0;
  if (!clock?.runningSince) return banked;
  const since = Date.parse(clock.runningSince);
  if (!Number.isFinite(since)) return banked;
  return banked + Math.max(0, (now - since) / 1000) * (Number(clock.crew) || 1);
}

const fmtManHours = (manSec) => ((Number(manSec) || 0) / 3600).toFixed(1);

/* ---------------- One way to log work ----------------
   Every work order, and every run, has one Start / Stop. Start picks who
   and which step(s), and the clock runs on the order itself, so the
   office and every phone see the same running number and it keeps
   counting if the app is closed (it stores when it started, never a
   ticking value). Stop opens the board count form for each step picked,
   with the time already filled in, and that saved batch is the record:
   boards in and out, inventory moved, per-step rates, labor.

   Older orders may still carry the retired job clock (a number crew and
   banked man-seconds, no jobs). Those hours are kept as "earlier clock
   hours" so nothing already counted disappears. */
const sessionActive = (clock) => !!(clock && Array.isArray(clock.jobs) && clock.jobs.length);
const sessionWallSec = (clock, now = Date.now()) => {
  const banked = Number(clock?.wallSec) || 0;
  const since = Date.parse(clock?.runningSince || "");
  return banked + (Number.isFinite(since) ? Math.max(0, (now - since) / 1000) : 0);
};
const legacyManSec = (clock) => (sessionActive(clock) ? Number(clock.bankedManSec) || 0 : clockManSeconds(clock));
const sessionJobsLabel = (clock) => [...new Set((clock?.jobs || []).map((j) => stepLabel(j.step)))].join(", ");

// Several people can be on one order at once, each on their own step
// (Loya sorting while Will chops), so an order carries a list of clocks.
// Orders from before that kept one clock in `clock`; that one still
// counts and still stops, it just isn't where new clocks go.
const woSessions = (t) => {
  const list = Array.isArray(t?.clocks) ? t.clocks.filter(sessionActive) : [];
  if (sessionActive(t?.clock) && !list.some((x) => x.id === "main")) list.unshift({ ...t.clock, id: "main" });
  return list;
};

function useWorkSession({ target, kind, onSessionsChange, onStopAndLog, onEvent }) {
  const clock = target.clock || {};
  const list = woSessions(target);
  const anyRunning = list.some((x) => x.runningSince);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!anyRunning) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [anyRunning]);

  // Every write puts all clocks in `clocks` and leaves only the old job
  // clock's banked hours in `clock`, so the old single clock moves over
  // the first time anything changes.
  const write = (next) => onSessionsChange({
    clocks: next.filter(sessionActive),
    clock: { bankedManSec: legacyManSec(clock) },
  });
  const patchOne = (id, fn) => write(woSessions(target).map((x) => (x.id === id ? fn(x) : x)));
  const what = (x) => `${sessionJobsLabel(x)}${x.crew?.length ? `, ${x.crew.join(" + ")}` : ""}`;

  const sessions = list.map((x) => {
    const crew = Array.isArray(x.crew) ? x.crew : [];
    const wallSec = sessionWallSec(x);
    return {
      id: x.id, clock: x, crew, wallSec, running: !!x.runningSince, headcount: Math.max(1, crew.length),
      pause: () => patchOne(x.id, (c) => ({ ...c, wallSec: sessionWallSec(c), runningSince: "" })),
      resume: () => patchOne(x.id, (c) => ({ ...c, runningSince: new Date().toISOString() })),
      // Fix a clock someone forgot to start or stop. A running clock keeps
      // running from the new time.
      setTime: (secs) => {
        const sec = Math.max(0, Math.round(Number(secs) || 0));
        patchOne(x.id, (c) => ({ ...c, wallSec: sec, runningSince: c.runningSince ? new Date().toISOString() : "" }));
        onEvent?.(`Changed the ${sessionJobsLabel(x)} clock from ${fmtDuration(wallSec)} to ${fmtDuration(sec)}`);
      },
      // A straight run of several steps shares one clock, so the time is
      // split evenly across them. Each count form shows its share and can
      // be fixed.
      stop: () => {
        const total = Math.round(sessionWallSec(x));
        const per = Math.round(total / x.jobs.length);
        const queue = x.jobs.map((j) => ({
          ...j, crew, seconds: per,
          workOrderId: kind === "wo" ? target.id : "",
          runId: kind === "run" ? target.id : "", runNumber: kind === "run" ? target.number : "",
          label: target.number,
        }));
        write(woSessions(target).filter((c) => c.id !== x.id));
        onEvent?.(`Stopped working after ${fmtDuration(total)} (${what(x)})`);
        onStopAndLog(queue);
      },
      cancel: () => {
        if (!window.confirm(`Throw away the ${sessionJobsLabel(x)} clock without logging it?`)) return;
        write(woSessions(target).filter((c) => c.id !== x.id));
        onEvent?.(`Canceled the ${sessionJobsLabel(x)} clock at ${fmtDuration(wallSec)} without logging`);
      },
    };
  });

  const start = (queue) => {
    if (!queue.length) return;
    const names = queue[0].crew || [];
    write([...woSessions(target), {
      id: uid(), runningSince: new Date().toISOString(), wallSec: 0, crew: names,
      jobs: queue.map((j) => ({ step: j.step, lineId: j.lineId || "", seedInboundId: j.seedInboundId || "", seedOutboundId: j.seedOutboundId || "" })),
    }]);
    onEvent?.(`Started working: ${[...new Set(queue.map((j) => stepLabel(j.step)))].join(", ")} (${names.join(" + ")})`);
  };
  const liveManSec = sessions.reduce((a, x) => a + x.wallSec * x.headcount, 0);
  return { clock, sessions, active: sessions.length > 0, liveManSec, start };
}

// Hours and minutes boxes for fixing a clock or a logged time.
function TimeEdit({ seconds, onSave, onCancel, saveLabel = "Set" }) {
  const [h, setH] = useState(String(Math.floor((seconds || 0) / 3600)));
  const [m, setM] = useState(String(Math.floor(((seconds || 0) % 3600) / 60)));
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <input type="number" min="0" style={{ ...inputStyle, width: 64 }} value={h} onChange={(e) => setH(e.target.value)} />
      <span style={{ fontFamily: MONO, fontSize: 12 }}>h</span>
      <input type="number" min="0" style={{ ...inputStyle, width: 64 }} value={m} onChange={(e) => setM(e.target.value)} />
      <span style={{ fontFamily: MONO, fontSize: 12 }}>m</span>
      <Btn kind="primary" onClick={() => onSave((Number(h) || 0) * 3600 + (Number(m) || 0) * 60)}><Check size={13} /> {saveLabel}</Btn>
      {onCancel && <Btn onClick={onCancel}>Cancel</Btn>}
    </div>
  );
}

// The top of an order or run: each clock going on it, with its own Stop,
// and Start for another step when someone else picks up a different one.
function WorkSessionBar({ session, onStartClick, canStart = true }) {
  if (!session.active) {
    return canStart ? (
      <Btn kind="moss" onClick={onStartClick} big><Play size={16} /> Start working</Btn>
    ) : null;
  }
  return (
    <div className="space-y-2">
      {session.sessions.map((x) => (
        <div key={x.id} className="flex items-center gap-2 flex-wrap">
          <span style={{ fontFamily: MONO, fontWeight: 800, fontSize: 15, color: x.running ? "#9BD18B" : C.gold }}>
            {x.running ? "●" : "❚❚"} {fmtDuration(x.wallSec)}
          </span>
          <span style={{ fontSize: 13, fontWeight: 700 }}>{sessionJobsLabel(x.clock)}{x.crew.length ? ` · ${x.crew.join(" + ")}` : ""}</span>
          {/* Breaks and lunch: pause keeps the clock on the order without
              counting, and nothing gets logged until the job's done. */}
          {x.running
            ? <Btn onClick={x.pause}><Pause size={13} /> Pause</Btn>
            : <Btn kind="moss" onClick={x.resume}><Play size={13} /> Resume</Btn>}
          <Btn kind="primary" onClick={x.stop}><Square size={13} /> Stop and log</Btn>
        </div>
      ))}
      {canStart && <Btn kind="moss" onClick={onStartClick}><Plus size={14} /> Start another step</Btn>}
    </div>
  );
}

// One clock in the Work panel: the big time, who and what, and its
// controls, including fixing the time when someone forgot to start or stop.
function SessionCard({ x }) {
  const [editing, setEditing] = useState(false);
  return (
    <div className="rounded-sm p-3 mb-2" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
      <div style={{ fontFamily: MONO, fontSize: 30, fontWeight: 800, lineHeight: 1, color: x.running ? C.moss : C.gold }}>
        {fmtDuration(x.wallSec)}
      </div>
      <div className="mt-1 text-sm" style={{ fontWeight: 700 }}>
        {sessionJobsLabel(x.clock)} · {x.crew.join(" + ") || "crew not set"}
      </div>
      <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
        {x.running ? "running" : "paused"} · {x.headcount} on it
      </div>
      {editing ? (
        <div className="mt-3">
          <div className="text-xs mb-1" style={{ color: C.faint }}>How long has this been going?</div>
          <TimeEdit seconds={x.wallSec} onSave={(sec) => { x.setTime(sec); setEditing(false); }} onCancel={() => setEditing(false)} />
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {x.running
            ? <Btn onClick={x.pause}><Pause size={13} /> Pause</Btn>
            : <Btn kind="moss" onClick={x.resume}><Play size={13} /> Resume</Btn>}
          <Btn kind="primary" onClick={x.stop}><Square size={13} /> Stop and log</Btn>
          <Btn onClick={() => setEditing(true)}><Clock size={13} /> Edit time</Btn>
          <Btn onClick={x.cancel}><X size={13} /> Cancel</Btn>
        </div>
      )}
    </div>
  );
}

function WorkPanel({ target, kind, session, goals, sortLog, runs, workOrders, onStartClick, canStart = true }) {
  const est = kind === "run" ? estimateRun(target, workOrders, goals) : estimateWorkOrder(target, goals);
  const loggedBy = kind === "run" ? loggedManSecondsForRun(sortLog, target.id) : loggedManSecondsByStep(sortLog, target.id, runs, workOrders);
  const loggedTotal = Object.values(loggedBy).reduce((a, b) => a + b, 0);
  const earlier = legacyManSec(session.clock);
  const live = session.liveManSec;
  const actual = earlier + loggedTotal + live;
  const estSec = est.hours * 3600;
  const pct = estSec > 0 ? actual / estSec : 0;
  const over = estSec > 0 && actual > estSec;

  const stepIds = WORK_STEPS.map((s) => s.id).filter((id) => est.rows.some((r) => r.step === id) || loggedBy[id]);
  const cell = { padding: "4px 6px", fontFamily: MONO, fontSize: 11.5, textAlign: "right" };

  return (
    <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${session.active ? C.moss : over ? C.redwood : C.kraftDark}` }}>
      <div className="flex items-center gap-1.5 mb-2" style={{ fontWeight: 800 }}>
        <Timer size={16} style={{ color: C.faint }} /> Work
      </div>

      {session.sessions.map((x) => <SessionCard key={x.id} x={x} />)}
      {canStart && (
        <div className="mb-3">
          <Btn kind="moss" onClick={onStartClick}>{session.active ? <><Plus size={13} /> Start another step</> : <><Play size={13} /> Start working</>}</Btn>
          <div className="mt-1 text-xs" style={{ color: C.faint }}>
            {session.active
              ? "Someone on a different step? Give them their own clock so each step gets its own time."
              : "Pick who and what. The clock runs here where everyone can see it. Stop it to log the work."}
          </div>
        </div>
      )}

      <div style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800, lineHeight: 1, color: over ? C.redwood : C.ink }}>
        {fmtManHours(actual)}
        <span style={{ fontSize: 13, color: C.faint, fontWeight: 700 }}> / {estSec > 0 ? fmtManHours(estSec) : "?"} man-hrs</span>
      </div>
      <div className="mt-1" style={{ fontFamily: MONO, fontSize: 11, color: over ? C.redwood : C.faint }}>
        {estSec > 0
          ? (over ? `${fmtManHours(actual - estSec)} hrs over the estimate` : `${fmtManHours(estSec - actual)} hrs left · ${Math.round(pct * 100)}% used`)
          : "no estimate yet"}
      </div>
      {estSec > 0 && (
        <div className="mt-2 rounded-sm overflow-hidden" style={{ height: 8, background: C.kraft }}>
          <div style={{ width: `${Math.min(100, pct * 100)}%`, height: "100%", background: over ? C.redwood : C.moss }} />
        </div>
      )}

      {stepIds.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
                {["Step", "SF", "SF/man-hr", "Estimate", "Logged"].map((h, i) => (
                  <th key={h} style={{ ...cell, textAlign: i === 0 ? "left" : "right", fontSize: 10, color: C.faint, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {stepIds.map((id) => {
                const r = est.rows.find((x) => x.step === id);
                const logged = loggedBy[id] || 0;
                const stepOver = r?.hours > 0 && logged > r.hours * 3600;
                return (
                  <tr key={id} style={{ borderBottom: `1px solid ${C.kraft}` }}>
                    <td style={{ ...cell, textAlign: "left", fontFamily: "inherit", fontSize: 13 }}>{stepLabel(id)}</td>
                    <td style={cell}>{r ? fmtConv(r.sf) : ""}</td>
                    <td style={{ ...cell, color: r?.rate ? C.faint : C.warn }}>{r ? (r.rate ? `${num(r.rate)}${r.source === "set" ? " set" : ""}` : "no rate") : ""}</td>
                    <td style={{ ...cell, fontWeight: 700 }}>{r?.rate ? fmtManHours(r.hours * 3600) : ""}</td>
                    <td style={{ ...cell, color: stepOver ? C.redwood : C.ink }}>{logged ? fmtManHours(logged) : ""}</td>
                  </tr>
                );
              })}
              <tr>
                <td style={{ ...cell, textAlign: "left", fontFamily: "inherit", fontSize: 13, fontWeight: 800 }}>Total</td>
                <td style={cell} />
                <td style={cell} />
                <td style={{ ...cell, fontWeight: 800 }}>{fmtManHours(estSec)}</td>
                <td style={{ ...cell, fontWeight: 800 }}>{loggedTotal ? fmtManHours(loggedTotal) : ""}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-2 space-y-0.5" style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint }}>
        {kind === "wo" && est.rows.length === 0 && (target.lines || []).length > 0 && <div>Check the process steps on each line to get an estimate.</div>}
        {est.missing.length > 0 && <div style={{ color: C.warn }}>No rate for {est.missing.map((r) => r.label).join(", ")}. Set one in Settings to count it.</div>}
        {est.unsized > 0 && <div style={{ color: C.warn }}>{est.unsized} line{est.unsized === 1 ? " has" : "s have"} steps checked but no quantity.</div>}
        {kind === "wo" && <div>Logged includes this order's share of any runs it was in, split by square feet.</div>}
        {earlier > 0 && <div>Includes {fmtManHours(earlier)} hrs from the old job clock.</div>}
      </div>
    </div>
  );
}

// Small live line for the board, so a job someone is working on right now
// is visible without opening it.
function ClockBadge({ wo }) {
  const list = woSessions(wo);
  const running = list.some((c) => c.runningSince);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setTick((n) => n + 1), 15000);
    return () => clearInterval(t);
  }, [running]);
  if (!list.length) return null;
  return list.map((c) => (
    <div key={c.id} className="mt-1" style={{ fontFamily: MONO, fontSize: 10.5, fontWeight: 700, color: c.runningSince ? C.moss : C.gold }}>
      {c.runningSince ? "● " : "❚❚ "}{fmtDuration(sessionWallSec(c)).slice(0, 5)} · {sessionJobsLabel(c)}{c.crew?.length ? ` · ${c.crew.join(" + ")}` : ""}
    </div>
  ));
}

/* How long a work order has been open, and how long until it has to ship.

   "Open for" runs from when the order was created. Orders made before
   createdAt existed only carry a date, so those read in whole days: an
   hour count from midnight would be a number that looks exact and isn't.
   Once an order ships, it stops at the ship moment.

   The ship countdown runs to the ship date at the ship time. With no
   time set it counts to 5:00 PM, the end of the working day, and says
   so, so nobody reads a made-up deadline as a real one. */
const DEFAULT_SHIP_TIME = "17:00";

function woOpenedAt(wo) {
  const t = Date.parse(wo.createdAt || "");
  if (Number.isFinite(t)) return { at: t, exact: true };
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(wo.date || "");
  return m ? { at: new Date(+m[1], +m[2] - 1, +m[3]).getTime(), exact: false } : null;
}

function woShipDeadline(wo) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(wo.shipDate || "");
  if (!m) return null;
  const [hh, mi] = (wo.shipTime || DEFAULT_SHIP_TIME).split(":").map(Number);
  return new Date(+m[1], +m[2] - 1, +m[3], hh || 0, mi || 0).getTime();
}

// Days and hours when it's more than a day out, hours and minutes inside
// a day, since that's when the minutes start to matter.
function fmtSpan(ms) {
  const mins = Math.floor(Math.abs(ms) / 60000);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function WoTimers({ wo }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);
  const now = Date.now();
  const shipped = wo.status === "shipped";
  const shippedAt = Date.parse(wo.shippedAt || "");
  const end = shipped && Number.isFinite(shippedAt) ? shippedAt : now;

  const opened = woOpenedAt(wo);
  const deadline = woShipDeadline(wo);

  let openText = "no open date";
  if (opened) {
    const ms = Math.max(0, end - opened.at);
    openText = opened.exact ? fmtSpan(ms) : `${Math.floor(ms / 86400000)} day${Math.floor(ms / 86400000) === 1 ? "" : "s"}`;
  }

  let shipLabel = "SHIPS IN", shipText = "no ship date", shipColor = "#fff", shipSub = "";
  if (deadline) {
    const when = new Date(deadline);
    shipSub = `${when.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}, ${when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}${wo.shipTime ? "" : " (no ship time set)"}`;
    if (shipped && Number.isFinite(shippedAt)) {
      const diff = deadline - shippedAt;
      shipLabel = "SHIPPED";
      shipText = diff >= 0 ? `${fmtSpan(diff)} early` : `${fmtSpan(diff)} late`;
      shipColor = diff >= 0 ? C.mossLight : "#E8A08F";
    } else if (deadline < now) {
      shipLabel = "PAST SHIP TIME";
      shipText = `${fmtSpan(now - deadline)} over`;
      shipColor = "#E8A08F";
    } else {
      shipText = fmtSpan(deadline - now);
      shipColor = deadline - now < 86400000 ? C.gold : "#fff";
    }
  }

  const tile = (label, value, color, sub) => (
    <div className="flex-1 rounded-sm px-2 py-1" style={{ background: "#2a241d", border: "1px solid #4a423a", minWidth: 130 }}>
      <div className="flex items-baseline gap-2 flex-wrap">
        <span style={{ fontFamily: MONO, fontSize: 9.5, letterSpacing: "0.08em", color: C.kraftDark }}>{label}</span>
        <span style={{ fontFamily: MONO, fontSize: 15, fontWeight: 800, color, lineHeight: 1.2 }}>{value}</span>
      </div>
      {sub && <div style={{ fontFamily: MONO, fontSize: 10, color: C.kraftDark }}>{sub}</div>}
    </div>
  );

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {tile(shipped ? "WAS OPEN" : "OPEN FOR", openText, "#fff", opened ? `since ${new Date(opened.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : "")}
      {tile(shipLabel, shipText, shipColor, shipSub)}
    </div>
  );
}

/* ---------------- Work order history ----------------
   Who did what to a work order, and when, shown at the bottom of the
   work order. There's no login, so "who" is the name this device was
   set to in the header (DeviceUserPicker).

   Entries live in their own collection, not on the work order: two
   people editing the same order at once would otherwise overwrite each
   other's entries along with the order, and a history that can lose
   lines isn't one. Separate rows with their own ids merge cleanly.

   Changes are found by comparing each order before and after a save,
   not by hooking every button, so nothing that edits an order can slip
   past. Typing lands as one line per stretch rather than one per
   keystroke. Work logs aren't copied in: the panel reads them straight
   from the production log. GNWS Office writes to the same history. */

const DEVICE_USER_KEY = "gnws-device-user";
const readDeviceUser = () => { try { return localStorage.getItem(DEVICE_USER_KEY) || ""; } catch { return ""; } };
const writeDeviceUser = (name) => { try { localStorage.setItem(DEVICE_USER_KEY, name); } catch { /* private browsing: still set for this visit */ } };

// How long a stretch of typing in one field stays one line.
const HISTORY_FOLD_MS = 3 * 60 * 1000;

const histText = (v) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
};

// What changed between two versions of one order, in words. `typing`
// marks the fields people type into, which fold together (foldHistory).
function describeWOChanges(a, b, { customers, products, statusLabel }) {
  const out = [];
  const same = (x, y) => JSON.stringify(x ?? "") === JSON.stringify(y ?? "");
  const event = (field, label) => out.push({ field, label });
  const change = (field, label, from, to, typing = false) => {
    const f = histText(from), t = histText(to);
    if (f !== t) out.push({ field, label, from: f, to: t, typing });
  };
  if (!a) { event("created", "Created the work order"); return out; }
  if (!b) { event("deleted", "Deleted the work order"); return out; }
  const customer = (id) => (id ? customers.find((c) => c.id === id)?.company || "unknown customer" : "");
  const brand = (k) => BRANDS[k || DEFAULT_BRAND]?.label || k;
  const item = (l) => products.find((p) => p.id === l?.productId)?.sku || String(l?.desc || "").trim() || "custom item";
  const sf = (q) => (q === "" || q == null ? "" : `${fmtConv(q)} SF`);

  change("status", "Status", statusLabel[a.status || "not_started"] || a.status, statusLabel[b.status || "not_started"] || b.status);
  if (!!a.starred !== !!b.starred) event("starred", b.starred ? "Starred as urgent" : "Took the star off");
  change("title", "Title", a.title, b.title, true);
  change("number", "Number", a.number, b.number, true);
  change("customer", "Customer", customer(a.customerId), customer(b.customerId));
  change("brand", "Prints under", brand(a.brand), brand(b.brand));
  change("date", "Order date", a.date, b.date, true);
  change("assignees", "Assigned to", (a.assignees || []).join(", "), (b.assignees || []).join(", "));
  change("readyByDate", "Ready by", a.readyByDate, b.readyByDate, true);
  change("shipDate", "Ship date", a.shipDate, b.shipDate, true);
  change("shipTime", "Ship time", a.shipTime, b.shipTime, true);
  change("shipVia", "Ship via", a.shipVia, b.shipVia, true);
  change("notes", "Notes", a.notes, b.notes, true);
  if (!!a.dropShip !== !!b.dropShip) event("dropShip", b.dropShip ? "Turned ship-to address on" : "Turned ship-to address off");
  change("shipTo", "Ship-to address", shipToLines(a.shipTo).join(", "), shipToLines(b.shipTo).join(", "), true);
  change("customerPO", "Customer PO #", a.customerPO, b.customerPO, true);
  if (!!a.archived !== !!b.archived) event("archived", b.archived ? "Archived" : "Took it out of the archive");
  if (b.quoteId && !same(a.quoteId, b.quoteId)) event("quote", "Linked a quote");
  if (b.salesOrderId && !same(a.salesOrderId, b.salesOrderId)) event("salesOrder", "Linked a sales order");
  // Shipments: added, removed, or tracking moved to a new status.
  {
    const sa = a.shipments || [], sb = b.shipments || [];
    const tag = (x) => `${x.carrier ? String(x.carrier).toUpperCase() : ""} ${x.trackingNumber || ""}`.trim();
    for (const x of sb) {
      const was = sa.find((y) => y.id === x.id);
      if (!was) event(`ship:${x.id}`, x.via === "shippo" ? `Bought a label, ${tag(x)}` : `Added tracking ${tag(x)}`);
      else if (was.status !== x.status) event(`ship:${x.id}:st`, `Tracking ${tag(x)}: ${(TRACK_STATUS[x.status] || TRACK_STATUS.UNKNOWN).label}`);
    }
    for (const x of sa) if (!sb.find((y) => y.id === x.id)) event(`ship:${x.id}`, `Removed tracking ${tag(x)}`);
  }
  if (b.shopifySync?.status === "synced" && a.shopifySync?.status !== "synced") {
    event("shopifySync", `Sent tracking to Shopify${b.shopifySync.tracking ? ` (${b.shopifySync.tracking})` : ""}`);
  }
  {
    const la = (a.loadPhotos || []).length, lb = (b.loadPhotos || []).length;
    if (lb > la) event("loadPhotos", `Added ${lb - la === 1 ? "a photo" : `${lb - la} photos`} of the load`);
    else if (lb < la) event("loadPhotos", "Removed a photo of the load");
  }

  // The work clock's start, stop and cancel are logged as events by the
  // work panel itself; pause and resume show up here. Older orders may
  // still carry the retired job clock, which is described the old way.
  // Each clock is matched by id, so pausing one of several clocks names
  // the step it was on.
  {
    const la = woSessions(a), lb = woSessions(b);
    lb.forEach((x) => {
      const was = la.find((y) => y.id === x.id);
      if (!was) return;
      if (was.runningSince && !x.runningSince) event(`clock:${x.id}`, `Paused the ${sessionJobsLabel(x)} clock at ${fmtDuration(sessionWallSec(x))}`);
      else if (!was.runningSince && x.runningSince && Number(was.wallSec) === Number(x.wallSec)) event(`clock:${x.id}`, `Resumed the ${sessionJobsLabel(x)} clock`);
    });
  }
  const ca = a.clock || {}, cb = b.clock || {};
  if (!same(ca, cb)) {
    if (sessionActive(ca) || sessionActive(cb) || Array.isArray(b.clocks)) {
      // Covered above, or the old clock moving over to the clock list.
    } else {
      const crewA = Number(ca.crew) || 1, crewB = Number(cb.crew) || 1;
      const banked = Number(cb.bankedManSec) || 0;
      const hrs = `${(banked / 3600).toFixed(1)} man-hrs`;
      if (crewA !== crewB) change("clockCrew", "Crew on the job clock", crewA, crewB);
      else if (!ca.runningSince && cb.runningSince && banked === (Number(ca.bankedManSec) || 0)) event("clock", `Started the job clock (${crewB} on it)`);
      else if (!cb.runningSince && banked === 0 && (ca.runningSince || Number(ca.bankedManSec) > 0)) event("clock", "Reset the job clock");
      else if (ca.runningSince && !cb.runningSince) event("clock", `Paused the job clock at ${hrs}`);
      else if (banked !== (Number(ca.bankedManSec) || 0)) event("clock", `Set the job clock to ${hrs}`);
    }
  }

  const before = new Map((a.lines || []).map((l) => [l.id, l]));
  const afterIds = new Set((b.lines || []).map((l) => l.id));
  (b.lines || []).forEach((l) => {
    const p = before.get(l.id);
    const name = item(l);
    const key = `line:${l.id}`;
    if (!p) { event(key, l.productId || l.desc ? `Added a line: ${name}` : "Added a line"); return; }
    const picked = !same(p.productId, l.productId);
    if (picked) change(`${key}:item`, "Line item", item(p), name);
    if (!l.productId) change(`${key}:desc`, "Line description", p.desc, l.desc, true);
    change(`${key}:qty`, `${name} quantity`, sf(p.qtySF), sf(l.qtySF), true);
    if (!!p.done !== !!l.done) event(`${key}:done`, l.done ? `Checked off ${name}` : `Unchecked ${name}`);
    PROCESS_STEPS.forEach((st) => {
      if (!!p.stepsDone?.[st.id] !== !!l.stepsDone?.[st.id]) event(`${key}:sd:${st.id}`, `${name}: ${st.label} ${l.stepsDone?.[st.id] ? "done" : "not done"}`);
    });
    change(`${key}:note`, `${name} note`, p.note, l.note, true);
    change(`${key}:spec`, `${name} spec`, specLine(p.spec), specLine(l.spec), true);
    const photos = (s) => (s?.photos || []).length;
    if (photos(p.spec) !== photos(l.spec)) event(`${key}:photo`, photos(l.spec) > photos(p.spec) ? `Added a reference photo to ${name}` : `Removed a reference photo from ${name}`);
    // Picking an item loads that item's usual steps. That's part of the
    // pick, not a string of separate step changes.
    if (!picked) PROCESS_STEPS.forEach((s) => {
      if (!!p.steps?.[s.id] !== !!l.steps?.[s.id]) event(`${key}:step`, `${name}: ${l.steps?.[s.id] ? "added" : "removed"} the ${s.label} step`);
    });
  });
  (a.lines || []).forEach((l) => { if (!afterIds.has(l.id)) event(`line:${l.id}`, `Removed a line: ${item(l)}`); });
  return out;
}

function makeHistoryEntry(wo, c, by, via) {
  const e = {
    id: uid(), woId: wo.id, woNumber: wo.number || "", at: new Date().toISOString(), by: by || "",
    field: c.field, label: via ? `${c.label} (${via})` : c.label,
  };
  if (c.from !== undefined) { e.from = c.from; e.to = c.to; }
  if (c.typing && !via) e.typing = true;
  return e;
}

// Every order that differs between two versions of the list. Unchanged
// orders keep the same object, so they're skipped without a look.
function diffWorkOrders(prevList, nextList, ctx, by, via) {
  const before = new Map((prevList || []).map((w) => [w.id, w]));
  const seen = new Set();
  const entries = [];
  (nextList || []).forEach((w) => {
    seen.add(w.id);
    const p = before.get(w.id);
    if (p !== w) describeWOChanges(p, w, ctx).forEach((c) => entries.push(makeHistoryEntry(w, c, by, via)));
  });
  before.forEach((w, id) => {
    if (!seen.has(id)) describeWOChanges(w, null, ctx).forEach((c) => entries.push(makeHistoryEntry(w, c, by, via)));
  });
  return entries;
}

// New lines go on top. Typing folds into that order's latest line when
// it's the same field, by the same person, within a few minutes. If the
// typing ends up back where it started, the line goes away, since nothing
// changed after all.
function foldHistory(list, entries) {
  let next = list;
  entries.forEach((e) => {
    if (e.typing) {
      let i = -1;
      next.forEach((h, j) => { if (h.woId === e.woId && (i < 0 || h.at > next[i].at)) i = j; });
      const last = next[i];
      if (last && last.typing && last.field === e.field && last.by === e.by && Date.parse(e.at) - Date.parse(last.at) < HISTORY_FOLD_MS) {
        const folded = { ...last, to: e.to, at: e.at, label: e.label };
        next = folded.from === folded.to ? next.filter((_, j) => j !== i) : next.map((h, j) => (j === i ? folded : h));
        return;
      }
    }
    next = [e, ...next];
  });
  return next;
}

const historyText = (h) => (h.from !== undefined ? `${h.label}: ${h.from || "blank"} → ${h.to || "blank"}` : h.label);

function workLogText(e) {
  const step = stepLabel(e.step || "sorting");
  const secs = Number(e.seconds) || 0;
  const boards = Number(e.inboundBoards ?? e.rawBoards) || 0;
  return [
    `Logged work: ${step}`,
    e.timeOnly ? "time only" : e.batchLabel && e.batchLabel !== step ? e.batchLabel : "",
    secs ? `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m` : "",
    boards ? `${num(boards)} boards in` : "",
  ].filter(Boolean).join(" · ");
}

// Printing is something that happened to the order too. The browser
// announces every print, Print button and Ctrl+P alike, with
// "beforeprint", so this listens while one of the printouts is open.
function usePrintLog(label, onLog) {
  const logRef = useRef(onLog);
  logRef.current = onLog;
  useEffect(() => {
    if (!label) return;
    const h = () => logRef.current?.(label);
    window.addEventListener("beforeprint", h);
    return () => window.removeEventListener("beforeprint", h);
  }, [label]);
}

// Who's using this device. There's no login, so the history can only say
// who did something if the device knows. Pick once; it's remembered here.
function DeviceUserPicker({ team, value, onChange }) {
  const names = [...new Set([...(team || []), ...(value ? [value] : [])])];
  return (
    <label className="flex items-center gap-1 min-w-0" style={{ color: value ? "rgba(255,255,255,0.65)" : C.gold }} title="Who's using this device. Shows in work order history.">
      <Users size={14} className="shrink-0" />
      <select
        value={value} onChange={(e) => onChange(e.target.value)}
        style={{ background: "transparent", color: value ? "#fff" : C.gold, border: `1px solid ${value ? "#4a423a" : C.gold}`, borderRadius: 2, padding: "2px 4px", fontFamily: MONO, fontSize: 12, maxWidth: 120, minWidth: 0 }}
      >
        <option value="" style={{ color: C.ink }}>Who are you?</option>
        {names.map((n) => <option key={n} value={n} style={{ color: C.ink }}>{n}</option>)}
      </select>
    </label>
  );
}

// Who's on this order. Tap names to put them on or take them off; the
// order then shows on the board card and in that person's My Week tab.
// Names come from the crew list (Settings), plus anyone already on it.
function AssigneePicker({ team, value, onChange, me }) {
  const on = value || [];
  const names = [...new Set([...(team || []), ...on])];
  const toggle = (n) => onChange(on.includes(n) ? on.filter((x) => x !== n) : [...on, n]);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {names.map((n) => {
        const picked = on.includes(n);
        return (
          <button
            key={n} type="button" onClick={() => toggle(n)}
            className="px-2.5 py-1 rounded-sm"
            style={{ fontFamily: MONO, fontSize: 12, fontWeight: picked ? 800 : 400, background: picked ? C.moss : "transparent", color: picked ? "#fff" : C.ink, border: `1px solid ${picked ? C.moss : C.kraftDark}` }}
          >
            {picked ? "✓ " : ""}{n}{n === me ? " (me)" : ""}
          </button>
        );
      })}
      {!names.length && <span style={{ fontSize: 12, color: C.faint }}>Add crew names in Settings first.</span>}
    </div>
  );
}

// A row of small name tags for a board card.
function AssigneeTags({ names }) {
  if (!names?.length) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {names.map((n) => (
        <span key={n} className="px-1.5 rounded-sm" style={{ fontFamily: MONO, fontSize: 10, fontWeight: 700, background: "#E7EEE3", color: C.moss, border: `1px solid ${C.moss}` }}>{n}</span>
      ))}
    </div>
  );
}

/* The history keeps every change, but most of it is housekeeping: moving
   a card on the board, retyping the title, ticking a step on a line,
   printing. The short view shows what happened to the job itself (status,
   dates, shipping, customer updates, work) and folds a status flipped and
   flipped back within a few minutes into nothing. "Show every change"
   still has it all. */
const HISTORY_QUIET_FIELDS = new Set(["title", "number", "notes", "brand", "date", "starred", "dropShip", "shipTime", "assignees", "quote", "salesOrder", "clockCrew", "customerPO"]);
const historyIsQuiet = (h) =>
  HISTORY_QUIET_FIELDS.has(h.field)
  || /^line:/.test(h.field || "")
  || /^clock/.test(h.field || "")
  || (h.field === "event" && /^(Moved on the board|Printed|Opened)/.test(h.label || ""));

// Status changes made back to back are one move: Open, Sorting, Open
// within ten minutes is nothing, and Open, Milling, Packed is just
// Open to Packed.
function foldStatusFlips(entries) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const first = run[0], last = run[run.length - 1];
    if (run.length === 1) out.push(first);
    else if (first.from !== last.to) out.push({ ...last, from: first.from });
    run = [];
  };
  entries.forEach((h) => {
    if (h.field !== "status") { flush(); out.push(h); return; }
    const prev = run[run.length - 1];
    if (prev && (new Date(h.at) - new Date(prev.at)) < 10 * 60 * 1000) run.push(h);
    else { flush(); run.push(h); }
  });
  flush();
  return out;
}

function WorkOrderHistory({ wo, history, sortLog, team, onAddTeamMember, onUpdateSort, onLog }) {
  const [showAll, setShowAll] = useState(false);
  const [everything, setEverything] = useState(false);
  const [editing, setEditing] = useState(null);
  // Closed by default: most of the time it's noise. Tap to open.
  const [open, setOpen] = useState(false);
  const mine = (history || []).filter((h) => h.woId === wo.id).slice().sort((x, y) => String(x.at).localeCompare(String(y.at)));
  const changes = everything ? mine : foldStatusFlips(mine.filter((h) => !historyIsQuiet(h)));
  const hidden = mine.length - changes.length;
  const rows = [
    ...changes.map((h) => ({ key: h.id, at: h.at, by: h.by, text: historyText(h) })),
    ...(sortLog || []).filter((e) => e.workOrderId === wo.id).map((e) => ({
      key: `log-${e.id}`, at: e.startedAt || `${e.date}T12:00:00`, dateOnly: !e.startedAt,
      by: e.by || (e.crew || []).join(" + "), text: workLogText(e), work: true, entry: e,
    })),
  ].sort((x, y) => new Date(y.at) - new Date(x.at));
  const when = (r) => {
    const d = new Date(r.at);
    if (Number.isNaN(d.getTime())) return r.at || "";
    return r.dateOnly
      ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
      : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  };
  const shown = showAll ? rows : rows.slice(0, 40);
  return (
    <div className="rounded-sm overflow-hidden mb-8" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
      <div className="px-4 py-3 flex items-center justify-between gap-2 flex-wrap" style={{ borderBottom: open ? `1px solid ${C.kraftDark}` : "none" }}>
        <button onClick={() => setOpen(!open)} className="flex items-center gap-1.5" style={{ fontWeight: 800 }} aria-expanded={open}>
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <Clock size={15} /> History
          <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 400, color: C.faint }}>({rows.length})</span>
        </button>
        {open && (
          <button onClick={() => setEverything(!everything)} className="text-xs underline" style={{ fontFamily: MONO, color: C.faint }}>
            {everything ? "Show the short version" : `Show every change${hidden > 0 ? ` (${hidden} more)` : ""}`}
          </button>
        )}
      </div>
      {!open ? null : rows.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm" style={{ color: C.faint }}>Nothing recorded yet. Everything done to this order from now on shows up here.</div>
      ) : shown.map((r) => (
        <div key={r.key} style={{ borderBottom: `1px solid ${C.kraft}` }}>
          <div className="px-4 py-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
            <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint, width: 120, flexShrink: 0 }}>{when(r)}</span>
            <span style={{ fontWeight: 700, minWidth: 70 }}>{r.by || <span style={{ color: C.faint, fontWeight: 400 }}>no name set</span>}</span>
            <span className="basis-full sm:basis-0 sm:flex-1 min-w-0" style={{ color: r.work ? C.moss : C.ink, overflowWrap: "anywhere" }}>{r.text}</span>
            {r.work && onUpdateSort && editing !== r.key && (
              <button onClick={() => setEditing(r.key)} title="Fix the time or who" className="flex items-center gap-1 text-xs px-2 py-0.5 rounded-sm" style={{ fontFamily: MONO, border: `1px solid ${C.kraftDark}` }}>
                <Pencil size={12} /> Edit
              </button>
            )}
          </div>
          {editing === r.key && (
            <WorkTimeEditor
              entry={r.entry} team={team} onAddTeamMember={onAddTeamMember}
              onSave={(patch) => {
                const was = Number(r.entry.seconds) || 0;
                onUpdateSort(r.entry, { ...r.entry, ...patch });
                if (was !== patch.seconds) onLog?.(`Changed logged ${stepLabel(r.entry.step || "sorting")} time from ${fmtDuration(was)} to ${fmtDuration(patch.seconds)}`);
                setEditing(null);
              }}
              onCancel={() => setEditing(null)}
            />
          )}
        </div>
      ))}
      {open && !showAll && rows.length > shown.length && (
        <div className="p-3"><Btn onClick={() => setShowAll(true)}>Show all {rows.length}</Btn></div>
      )}
      {open && <div className="px-4 py-2 text-xs" style={{ color: C.faint }}>Changes are recorded from Sep 15, 2026 on. Work logs go back further.</div>}
    </div>
  );
}

// When a logged piece of work ran. The app stamps an entry when the clock
// is stopped and logged, so that stamp is the end and the start is the
// length before it.
const workEnd = (e) => (e?.startedAt ? new Date(e.startedAt) : e?.date ? new Date(`${e.date}T12:00:00`) : null);
const workStart = (e) => { const end = workEnd(e); return end ? new Date(end.getTime() - (Number(e.seconds) || 0) * 1000) : null; };

// Fix the time and who on a logged piece of work, right from the order's
// history or the end of day check. Mostly for someone who forgot to stop
// the clock: set when they really stopped and the length follows. Boards
// and stock stay as they were logged. Any change takes the entry back off
// the shift lead's checked list, so it gets looked at again.
function WorkTimeEditor({ entry, team, onAddTeamMember, onSave, onCancel }) {
  const [crew, setCrew] = useState(entry.crew?.length ? entry.crew : (entry.by ? entry.by.split(" + ").filter(Boolean) : []));
  const [start, setStart] = useState(toLocalInput(workStart(entry)?.toISOString()));
  const [end, setEnd] = useState(toLocalInput(workEnd(entry)?.toISOString()));
  const startMs = start ? new Date(start).getTime() : NaN;
  const endMs = end ? new Date(end).getTime() : NaN;
  const sec = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.round((endMs - startMs) / 1000) : NaN;
  const bad = !Number.isFinite(sec) || sec < 0;
  // Typing hours and minutes moves the stop time.
  const setLength = (s) => { if (Number.isFinite(startMs)) setEnd(toLocalInput(new Date(startMs + s * 1000).toISOString())); };
  return (
    <div className="px-4 pb-3">
      <div className="rounded-sm p-3" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
        <CrewSelect team={team || []} crew={crew} onChange={setCrew} onAddMember={onAddTeamMember} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3">
          <label className="block">
            <div className="text-xs mb-1" style={{ color: C.faint, fontFamily: MONO }}>STARTED</div>
            <input type="datetime-local" style={inputStyle} value={start} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="block">
            <div className="text-xs mb-1" style={{ color: C.faint, fontFamily: MONO }}>STOPPED</div>
            <input type="datetime-local" style={inputStyle} value={end} onChange={(e) => setEnd(e.target.value)} />
          </label>
        </div>
        <div className="text-xs mt-3 mb-1" style={{ color: C.faint, fontFamily: MONO }}>OR SET HOW LONG</div>
        <TimeEdit key={bad ? "bad" : sec} seconds={bad ? 0 : sec} saveLabel="Use this" onSave={setLength} />
        <div className="flex items-center gap-2 flex-wrap mt-3">
          <span style={{ fontFamily: MONO, fontWeight: 800, color: bad ? C.redwood : C.ink }}>
            {bad ? "Stopped is before started" : fmtDuration(sec)}
          </span>
          <span className="flex-1" />
          <Btn kind="primary" disabled={bad} onClick={() => !bad && onSave({
            seconds: sec, startedAt: new Date(endMs).toISOString(), date: localDay(new Date(endMs).toISOString()),
            crew, by: crew.join(" + "), checkedBy: "", checkedAt: "",
          })}><Check size={13} /> Save</Btn>
          <Btn onClick={onCancel}>Cancel</Btn>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Customer updates ----------------
   When an order is packed, ships, or a date the customer was already
   given moves, the customer should hear about it. Nothing is sent on its
   own: the order shows up under "Customer updates to send", and Email
   customer opens a ready-written email in the mail app to read and send.
   Emailing or skipping is written to the order's history, and that's
   also what takes it off the list.

   It's all worked out from the work order history, so there's no second
   record to keep in step. An update is waiting when the order reached
   that moment after the last time that update was handled, and it's
   still true now: an order dragged back out of Packed isn't waiting on a
   "packed" email any more. History starts Sep 15, 2026, so nothing from
   before then turns up. GNWS Office has the same code. */

const UPDATE_DATE_FIELDS = { readyByDate: "ready date", shipDate: "ship date" };

// Was this history line an email going out, or a skip? Newer lines say so
// in `how`; older ones only in their wording.
const updHow = (h) => h.how || (/^Skipped/.test(h.label || "") ? "skipped" : "sent");

// Every customer update for an order's current state. Ones not dealt with
// yet come back with handled: null. Ones already emailed or skipped come
// back too, with who and when, so the button can say so and still offer a
// resend instead of vanishing the moment it's clicked.
function pendingCustomerUpdates(workOrders, history, statusLabel) {
  const byWo = {};
  (history || []).forEach((h) => { (byWo[h.woId] = byWo[h.woId] || []).push(h); });
  const out = [];
  (workOrders || []).forEach((wo) => {
    if (wo.archived) return;
    const entries = (byWo[wo.id] || []).slice().sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const handledList = (kind) => entries.filter((h) => h.field === "customerUpdate" && h.update === kind);
    const lastHandled = (kind, after = "") => {
      const h = handledList(kind).filter((x) => x.at > after).pop();
      return h ? { at: h.at, by: h.by || "", how: updHow(h) } : null;
    };
    ["packed", "shipped"].forEach((kind) => {
      if ((wo.status || "not_started") !== kind) return;
      const reached = entries.filter((h) => h.field === "status" && h.to === statusLabel[kind]).pop();
      if (!reached) return;
      out.push({ key: `${wo.id}:${kind}`, wo, kind, since: reached.at, handled: lastHandled(kind, reached.at) });
    });
    // A new date on an order that's already gone isn't news to anyone.
    if (wo.status === "shipped") return;
    // Both dates usually move together, and that's one piece of news, not
    // two, so every date that moved on an order goes out as one update.
    // Dates that moved since the last time this went out are pending. If
    // none did, the last batch that went out is shown as handled.
    const dateHandles = handledList("date").map((h) => h.at);
    const datesBetween = (after, upTo) => Object.keys(UPDATE_DATE_FIELDS).map((field) => {
      // Only a date that was already set counts. Setting one for the
      // first time isn't a change the customer was told about.
      const changes = entries.filter((h) => h.field === field && h.from && h.at > after && (!upTo || h.at <= upTo));
      if (!changes.length) return null;
      const from = changes[0].from;
      const to = upTo ? histText(changes[changes.length - 1].to) : histText(wo[field]);
      return to && to !== from ? { field, from, to, at: changes[changes.length - 1].at } : null;
    }).filter(Boolean);
    const done = dateHandles[dateHandles.length - 1] || "";
    const pending = datesBetween(done);
    if (pending.length) {
      out.push({ key: `${wo.id}:date`, wo, kind: "date", dates: pending, since: pending.map((d) => d.at).sort().pop(), handled: null });
    } else if (done) {
      const prev = dateHandles[dateHandles.length - 2] || "";
      const sentDates = datesBetween(prev, done);
      if (sentDates.length) out.push({ key: `${wo.id}:date`, wo, kind: "date", dates: sentDates, since: sentDates.map((d) => d.at).sort().pop(), handled: lastHandled("date", prev) });
    }
  });
  return out.sort((a, b) => String(b.since).localeCompare(String(a.since)));
}

const updCap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const updDate = (d, opts) => {
  const x = new Date(`${d}T12:00:00`);
  return Number.isNaN(x.getTime()) ? d : x.toLocaleDateString("en-US", opts);
};
const updLongDate = (d) => updDate(d, { weekday: "long", month: "long", day: "numeric" });
const updShortDate = (d) => updDate(d, { month: "short", day: "numeric" });

// "#2026-2582" for our own orders. Orders that came in from Shopify or
// Etsy use that store's number instead, since it's what's on the buyer's
// receipt.
function updOrderRef(wo) {
  if (wo.sourceRef && wo.customerPO) return `#${String(wo.customerPO).replace(/^.*#/, "")}`;
  const m = /^[A-Z]+-(\d{4}-\d+)/.exec(wo.number || "");
  return m ? `#${m[1]}` : wo.number || "";
}

// Who the email goes to. Online orders sit under a catch-all customer
// ("Shopify Customer"), so the real buyer is whoever order intake wrote
// into the notes; everyone else is their customer record.
function updRecipient(wo, customer) {
  const notes = wo.sourceRef ? String(wo.notes || "") : "";
  const buyerEmail = /\bEmail\s+([^\s@]+@[^\s@]+\.[A-Za-z]{2,})/.exec(notes)?.[1] || "";
  const buyerName = /\bby ([^.\n]+)\.\s*$/.exec(notes.split("\n")[0] || "")?.[1] || "";
  const name = buyerName || customer?.contact || "";
  return { email: buyerEmail || customer?.email || "", first: name.trim().split(/\s+/)[0] || "" };
}

// "ready date and ship date have moved from A to B" when they moved
// together, each one named separately when they didn't.
function updDatesText(dates, fmt, full) {
  const moved = (plural) => (full ? (plural ? "have moved" : "has moved") : "moved");
  const same = dates.every((d) => d.from === dates[0].from && d.to === dates[0].to);
  if (same) return `${dates.map((d) => UPDATE_DATE_FIELDS[d.field]).join(" and ")} ${moved(dates.length > 1)} from ${fmt(dates[0].from)} to ${fmt(dates[0].to)}`;
  return dates.map((d) => `${UPDATE_DATE_FIELDS[d.field]} ${moved(false)} from ${fmt(d.from)} to ${fmt(d.to)}`).join(", and the ");
}

function updWhat(u) {
  if (u.kind === "packed") return "packed and ready";
  if (u.kind === "shipped") return "shipped";
  return updDatesText(u.dates, updShortDate, false);
}

// Tracking for the shipped email, one block per shipment on the order:
// carrier, number(s) and the link to that carrier's tracking page. A
// multi-box shipment lists every box's number under one link.
function updTrackingLines(wo) {
  const list = (wo.shipments || []).filter((s) => s.trackingNumber);
  if (!list.length) return [];
  const lines = ["Tracking:"];
  list.forEach((s) => {
    const nums = [...new Set([s.trackingNumber, ...(s.labels || []).map((l) => l.trackingNumber).filter(Boolean)])];
    lines.push(`  ${carrierLabel(s.carrier)}${s.service ? ` ${s.service}` : ""}: ${nums.join(", ")}`);
    const link = trackingLink(s);
    if (link) lines.push(`  Track it here: ${link}`);
  });
  return lines;
}

function customerUpdateEmail(u, { customer, products, brandKey, sender }) {
  const wo = u.wo;
  const brand = BRANDS[brandKey] || BRANDS.ethica;
  const { first } = updRecipient(wo, customer);
  const ref = updOrderRef(wo);
  // A drop ship's customer is the distributor, so name their PO and who
  // it's for. The end customer never gets these.
  const po = isBlindShip(wo, customer) && wo.customerPO && !wo.sourceRef ? ` (your PO # ${wo.customerPO})` : "";
  const forWhom = isBlindShip(wo, customer) && shipToName(wo.shipTo) ? ` for ${shipToName(wo.shipTo)}` : "";
  const order = `order ${ref}${po}${forWhom}`;
  const items = (wo.lines || [])
    .map((l) => ({ l, p: products.find((x) => x.id === l.productId) }))
    .filter(({ p }) => !isShelfStock(p))
    .map(({ l, p }) => {
      const unit = l.displayUnit || "sf";
      return `  ${fmtConv(convertQty(p, l.qtySF, "sf", unit))} ${unitLabel(unit)}, ${p ? p.name : (l.desc || "custom item")}`;
    });

  let subject, news, tracking = [];
  if (u.kind === "packed") {
    subject = `Your order ${ref} is packed and ready`;
    news = `Your ${order} is packed and ready to ship.${wo.shipDate ? ` We're planning to ship it on ${updLongDate(wo.shipDate)}.` : ""}`;
  } else if (u.kind === "shipped") {
    const day = wo.shippedAt ? new Date(wo.shippedAt).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" }) : "";
    subject = `Your order ${ref} has shipped`;
    news = `Your ${order} shipped${day ? ` on ${day}` : ""}.${wo.shipVia ? ` It's on its way by ${wo.shipVia}.` : ""}`;
    tracking = updTrackingLines(wo);
  } else {
    subject = `An update on your order ${ref}`;
    news = `A quick update on your ${order}: the ${updDatesText(u.dates, updLongDate, true)}.`;
  }
  const signature = !sender || /^ero\b/i.test(sender) ? ["Ero Gorski", brand.name, "630-484-3242"] : [sender, brand.name];
  const body = [
    `Hi ${first || "there"},`, "", news, "",
    ...(tracking.length ? [...tracking, ""] : []),
    ...(items.length ? ["On this order:", ...items, ""] : []),
    "If you have any questions, just reply to this email.", "",
    "Thanks,", ...signature,
  ].join("\n");
  return { subject, body };
}

// Customer emails open as a Gmail draft in one of the shop's accounts.
// A mailto link handed them to whatever mail app the device defaults to,
// which on Ero's machine was Private Email, not where the shop's mail is.
const SEND_FROM = ["ethicawood@gmail.com", "info@ethicawood.com", "ero@ethicawood.com"];
const SEND_FROM_KEY = "gnws-send-from";
const readSendFrom = () => { try { const v = localStorage.getItem(SEND_FROM_KEY); return SEND_FROM.includes(v) ? v : SEND_FROM[0]; } catch { return SEND_FROM[0]; } };
function gmailComposeUrl({ from, to, subject, body }) {
  // encodeURIComponent, not URLSearchParams: that writes spaces as "+",
  // which Gmail can show as literal plus signs in the draft.
  // On a phone, Gmail's web compose link lands on a dead page instead of a
  // draft, so phones get a mailto, which opens the Gmail app.
  if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "")) {
    return `mailto:${to || ""}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }
  const q = { view: "cm", fs: "1", to: to || "", su: subject, body };
  return `https://mail.google.com/mail/u/${encodeURIComponent(from)}/?${Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

function CustomerUpdateItem({ u, customer, products, sender, onHandled, onOpenWO }) {
  const [brandKey, setBrandKey] = useState("ethica");
  const [from, setFrom] = useState(readSendFrom);
  const pickFrom = (v) => { setFrom(v); try { localStorage.setItem(SEND_FROM_KEY, v); } catch { /* just this visit */ } };
  const { email } = updRecipient(u.wo, customer);
  const who = customer?.company || u.wo.customerName || "No customer";
  const title = u.wo.title || u.wo.number;
  const h = u.handled;
  const sentBefore = h?.how === "sent";
  const when = h ? new Date(h.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  const send = () => {
    // Already went out once: say so, since the customer may already have
    // it. Still allowed, for when the draft never actually got sent.
    if (sentBefore && !window.confirm(`This update was already emailed ${when}${h.by ? ` by ${h.by}` : ""}, so the customer may have it.\n\nSend it again?`)) return;
    const { subject, body } = customerUpdateEmail(u, { customer, products, brandKey, sender });
    const url = gmailComposeUrl({ from, to: email, subject, body });
    if (url.startsWith("mailto:")) window.location.href = url;
    else window.open(url, "_blank", "noopener");
    onHandled(u, "sent", brandKey);
  };
  return (
    <div className="px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-2" style={{ borderBottom: `1px solid ${C.kraft}`, background: h ? C.paper : "transparent" }}>
      <div className="flex-1" style={{ minWidth: 200 }}>
        <div style={{ fontWeight: 700 }}>
          {onOpenWO ? <button onClick={() => onOpenWO(u.wo.id)} className="text-left hover:underline">{title}</button> : title}
        </div>
        <div className="text-sm" style={{ color: C.faint }}>
          {who} · <span style={{ color: C.ink, fontWeight: 700 }}>{updCap(updWhat(u))}</span>
        </div>
        {email
          ? <div className="text-xs" style={{ fontFamily: MONO, color: C.faint }}>to {email}</div>
          : <div className="text-xs" style={{ color: C.warn }}>No email on file, so the email opens without an address.</div>}
        {isBlindShip(u.wo, customer) && <div className="text-xs" style={{ color: C.faint }}>Drop ship: this goes to {who}, never to their customer.</div>}
        {u.kind === "shipped" && (
          (u.wo.shipments || []).some((x) => x.trackingNumber)
            ? <div className="text-xs" style={{ color: C.faint }}>Includes tracking: {(u.wo.shipments || []).filter((x) => x.trackingNumber).map((x) => `${carrierLabel(x.carrier)} ${x.trackingNumber}`).join(", ")}</div>
            : <div className="text-xs" style={{ color: C.warn }}>No tracking on this order. Add it under Shipping on the work order first if it has one.</div>
        )}
        {h && (
          <div className="text-xs mt-0.5 flex items-center gap-1" style={{ color: sentBefore ? C.moss : C.faint, fontWeight: 700 }}>
            {sentBefore ? <Check size={12} /> : null}
            {sentBefore ? "Emailed" : "Skipped"} {when}{h.by ? ` by ${h.by}` : ""}
          </div>
        )}
      </div>
      <select value={brandKey} onChange={(e) => setBrandKey(e.target.value)} style={{ ...inputStyle, width: "auto" }} title="Which company the email is written as">
        <option value="ethica">As Ethica Wood</option>
        <option value="gnws">As Good News Wood</option>
      </select>
      <select value={from} onChange={(e) => pickFrom(e.target.value)} style={{ ...inputStyle, width: "auto", fontFamily: MONO, fontSize: 12 }} title="Which Gmail account the draft opens in">
        {SEND_FROM.map((a) => <option key={a} value={a}>From {a}</option>)}
      </select>
      {h
        ? <Btn onClick={send}><Mail size={13} /> {sentBefore ? "Resend" : "Send anyway"}</Btn>
        : <Btn kind="primary" onClick={send}><Mail size={13} /> Email customer</Btn>}
      {!h && <Btn onClick={() => onHandled(u, "skipped")}>Skip</Btn>}
    </div>
  );
}

function CustomerUpdatesPanel({ updates, customers, products, sender, onHandled, onOpenWO }) {
  if (!updates?.length) return null;
  const toSend = updates.filter((u) => !u.handled).length;
  return (
    <div className="rounded-sm overflow-hidden mb-4" style={{ background: C.panel, border: `1px solid ${toSend ? C.gold : C.kraftDark}`, borderLeft: `4px solid ${toSend ? C.gold : C.kraftDark}` }}>
      <div className="px-4 py-3 flex items-center gap-2" style={{ borderBottom: `1px solid ${C.kraft}`, fontWeight: 800 }}>
        <Mail size={16} style={{ color: C.gold }} /> Customer updates{toSend ? " to send" : ""}
        {toSend > 0 && <span style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>{toSend}</span>}
      </div>
      {updates.map((u) => (
        <CustomerUpdateItem
          key={u.key} u={u} customer={customers.find((c) => c.id === u.wo.customerId)}
          products={products} sender={sender} onHandled={onHandled} onOpenWO={onOpenWO}
        />
      ))}
    </div>
  );
}

function CustomerUpdatesBadge({ count, onClick }) {
  if (!count) return null;
  return (
    <button
      onClick={onClick} title={`${count} customer update${count === 1 ? "" : "s"} waiting to be sent`}
      className="flex items-center gap-1 px-2 py-1 rounded-sm hover:opacity-85"
      style={{ background: C.gold, color: "#fff", fontFamily: MONO, fontSize: 12, fontWeight: 800 }}
    >
      <Mail size={13} /> {count}
    </button>
  );
}

/* ---------------- Shipping (Shippo) ----------------
   Boxed orders get their label right from the work order: pick the boxes
   (sizes come from the templates saved in Shippo), see rates, buy, print.
   The tracking number lands on the order so anyone can see where it is.
   Labels bought somewhere else can be added by hand to get tracking too.
   Pallets still go out on the bill of lading; this is for parcels.

   Rates show a price because you can't pick one without it, but nothing
   about cost is saved on the order. The server side is api/shippo.js. */

async function gnwsApi(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Server error ${r.status}`);
  return data;
}

// Where the box is going, in Shippo's shape. On a drop ship it's the end
// customer, never the distributor.
/* Some customers never get the boxes themselves. Huasna sells to its own
   customers, and their orders go to that person, not to Jethro in Arroyo
   Grande. Two settings on the customer cover it:
   - shipsToEndCustomer: nothing ships to this customer's own address
     unless an order is marked as going to them (a truckload, a pickup).
   - labelsFromCustomer: they make the labels. We send the box sizes and
     weights, they send labels back, and an order can't be marked shipped
     until its tracking numbers are on it.
   Without these, an order with no ship-to quietly used the customer's
   own address, which is how Imhof and Lantz went to Jethro. */
const neverShipToCustomer = (c) => !!(c?.shipsToEndCustomer || c?.labelsFromCustomer);
const hasFullShipTo = (wo) => isDropShip(wo) && !!(wo.shipTo?.address && wo.shipTo?.city && wo.shipTo?.zip);
const hasTracking = (wo) => (wo.shipments || []).some((s) => s.trackingNumber);
function shipBlock(wo, customer) {
  if (!customer || wo.goesToCustomer || !neverShipToCustomer(customer)) return "";
  const who = customer.company || "This customer";
  const person = customer.contact ? customer.contact.split(" ")[0] : who;
  if (customer.labelsFromCustomer && !hasTracking(wo) && !wo.labelsOn) {
    return `${who} orders go to their customer, not to ${who}. ${person} sends us the shipping labels: send ${person} the box sizes and weights, and only ship it on those labels. Marking it shipped asks to confirm the labels are on.`;
  }
  if (!hasFullShipTo(wo) && !hasTracking(wo)) {
    return `${who} orders go to their customer, never to ${who}'s own address. Tick Drop ship and fill in the end customer's address before this ships.`;
  }
  return "";
}

// The only thing missing is the customer's labels. A tracking number
// isn't needed to prove they went on: whoever ships can just say so.
const labelsAreTheOnlyBlock = (wo, customer) =>
  !!shipBlock(wo, customer) && !!customer?.labelsFromCustomer && !wo.goesToCustomer;
function askLabelsOn(wo, customer) {
  const who = customer?.contact ? customer.contact.split(" ")[0] : (customer?.company || "the customer");
  return window.confirm(`Are ${who}'s shipping labels printed and on the boxes for ${woTitle(wo) || wo.number}?\n\nOK marks it shipped. A tracking number can be added later but isn't required.`);
}

function shippoShipTo(wo, customer) {
  // Never fall back to the customer's own address for a customer whose
  // orders go to someone else. A blank address can't be shipped to; a
  // wrong one can.
  if (!isDropShip(wo) && neverShipToCustomer(customer) && !wo.goesToCustomer) return {};
  if (isDropShip(wo)) {
    const s = wo.shipTo || {};
    return { name: s.name, company: s.company, street1: s.address, street2: s.address2, city: s.city, state: s.state, zip: s.zip, country: s.country, phone: s.phone };
  }
  const c = customer || {};
  return { name: c.contact || c.company, company: c.contact ? c.company : "", street1: c.address, city: c.city, state: c.state, zip: c.zip, country: c.country, phone: c.phone, email: c.email };
}
const isUS = (country) => !country || /^(us|usa|united states)$/i.test(String(country).trim());

const TRACK_STATUS = {
  PRE_TRANSIT: { label: "Label made", color: C.faint },
  TRANSIT: { label: "In transit", color: C.gold },
  DELIVERED: { label: "Delivered", color: C.moss },
  RETURNED: { label: "Returned", color: C.redwood },
  FAILURE: { label: "Problem", color: C.redwood },
  UNKNOWN: { label: "No scans yet", color: C.faint },
};

// Box templates rarely change, so one fetch per app load is plenty.
let boxTemplatesCache = null;

function ShippingPanel({ wo, customer, products, onChange }) {
  // Buying is async, and the order can change while it waits (someone
  // ticks a line). Save onto whatever the order is by then, not the copy
  // from when the button was pressed.
  const woRef = useRef(wo);
  woRef.current = wo;
  const shipments = wo.shipments || [];
  const setShipments = (fn) => onChange({ ...woRef.current, shipments: fn(woRef.current.shipments || []) });

  const [mode, setMode] = useState(""); // "", "buy", "manual"
  const [boxes, setBoxes] = useState(boxTemplatesCache || []);
  const [parcels, setParcels] = useState([]);
  const [rates, setRates] = useState(null);
  const [messages, setMessages] = useState([]);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [manual, setManual] = useState({ carrier: "ups", trackingNumber: "" });
  const [bought, setBought] = useState(null);

  const to = shippoShipTo(wo, customer);
  const toLine = [to.company || to.name, to.street1, [to.city, to.state].filter(Boolean).join(", "), to.zip].filter(Boolean).join(", ");
  const addressReady = to.street1 && to.city && to.zip;
  // What the label is filed under in Shippo, per the fulfillment SOP:
  // order or PO # / WO # / customer, so a shipment can be found later
  // when someone calls about it.
  const shipReference = [wo.customerPO, wo.number, to.company || to.name || customer?.company].filter(Boolean).join(" / ");
  const domestic = isUS(to.country);

  // Shows a saved Shippo box by name when one is the same size, whichever
  // way round its sides were typed in (7x7x48 or 48x7x7).
  const sameSize = (a, b) => [a.length, a.width, a.height].map(Number).sort((x, y) => x - y).join("x") === [b.length, b.width, b.height].map(Number).sort((x, y) => x - y).join("x");
  const nameBoxes = (ps, templates) => ps.map((p) => {
    if (p.boxId) return p;
    const t = templates.find((b) => sameSize(b, p));
    return t ? { ...p, boxId: t.id } : p;
  });

  const startBuy = async () => {
    setMode("buy"); setRates(null); setErr(""); setBought(null); setMessages([]);
    let start = parcels;
    if (!start.length) {
      // Starts from each product's default box and count (Products tab),
      // or one blank box when none of the lines has one set.
      const defaults = defaultParcelsFor(wo, products);
      start = defaults.length
        ? defaults.map((g) => ({ key: uid(), boxId: "", length: String(g.length), width: String(g.width), height: String(g.height), weight: String(g.weight), count: g.count, from: g.label }))
        : [{ key: uid(), boxId: "", length: "", width: "", height: "", weight: "", count: 1 }];
      setParcels(boxTemplatesCache ? nameBoxes(start, boxTemplatesCache) : start);
    }
    if (boxTemplatesCache) return;
    setBusy("boxes");
    try {
      const d = await gnwsApi("/api/shippo", { action: "boxes" });
      boxTemplatesCache = d.boxes || [];
      setBoxes(boxTemplatesCache);
      setParcels((ps) => nameBoxes(ps, boxTemplatesCache));
    } catch (e) { setErr(e.message); }
    finally { setBusy(""); }
  };

  const setParcel = (key, patch) => { setRates(null); setParcels((ps) => ps.map((p) => (p.key === key ? { ...p, ...patch } : p))); };
  const pickBox = (key, boxId) => {
    const b = boxes.find((x) => x.id === boxId);
    setParcel(key, b ? { boxId, length: b.length, width: b.width, height: b.height, weight: b.weight || "" } : { boxId: "" });
  };
  const flatParcels = parcels.flatMap((p) => Array.from({ length: Math.max(1, Math.min(30, Number(p.count) || 1)) }, () => p));
  const parcelsOk = parcels.length > 0 && parcels.every((p) => Number(p.length) > 0 && Number(p.width) > 0 && Number(p.height) > 0 && Number(p.weight) > 0);

  const getRates = async () => {
    setBusy("rates"); setErr(""); setRates(null);
    try {
      const d = await gnwsApi("/api/shippo", {
        action: "rates", to, reference: shipReference,
        parcels: flatParcels.map(({ length, width, height, weight }) => ({ length, width, height, weight })),
        fromName: isBlindShip(wo, customer) ? customer?.company || "" : "",
      });
      setRates(d.rates || []);
      setMessages(d.messages || []);
    } catch (e) { setErr(e.message); }
    finally { setBusy(""); }
  };

  const buy = async (rate) => {
    if (!window.confirm(`Buy ${carrierLabel(rate.carrier)} ${rate.service} for $${rate.amount.toFixed(2)}? This charges the Shippo account.`)) return;
    setBusy(rate.id); setErr("");
    try {
      const d = await gnwsApi("/api/shippo", { action: "buy", rateId: rate.id, reference: shipReference });
      const rec = {
        id: uid(), carrier: String(rate.carrier || "").toLowerCase(), service: rate.service,
        trackingNumber: d.trackingNumber, trackingUrl: d.trackingUrl, labelUrl: d.labelUrl,
        labels: d.labels || [], boxes: flatParcels.length, via: "shippo",
        transactionId: d.transactionId, createdAt: new Date().toISOString(), status: "PRE_TRANSIT",
      };
      setShipments((list) => [...list, rec]);
      setBought(rec);
      setRates(null);
    } catch (e) { setErr(e.message); }
    finally { setBusy(""); }
  };

  const addManual = () => {
    const num = manual.trackingNumber.replace(/\s+/g, "");
    if (!num) return;
    setShipments((list) => [...list, { id: uid(), carrier: manual.carrier, trackingNumber: num, via: "manual", createdAt: new Date().toISOString(), status: "UNKNOWN" }]);
    setManual({ ...manual, trackingNumber: "" });
    setMode("");
  };

  // Checks tracking for anything not delivered yet. Only writes to the
  // order when the status actually changed, so opening a job doesn't
  // make a save (or a history line) every time.
  const [checking, setChecking] = useState(false);
  const refresh = async (list) => {
    const open = list.filter((s) => s.trackingNumber && s.status !== "DELIVERED" && s.status !== "RETURNED");
    if (!open.length) return;
    setChecking(true);
    const results = await Promise.all(open.map((s) =>
      gnwsApi("/api/shippo", { action: "track", carrier: s.carrier, trackingNumber: s.trackingNumber })
        .then((t) => ({ id: s.id, t })).catch(() => null)));
    setChecking(false);
    const changed = results.filter(Boolean).filter(({ id, t }) => {
      const s = list.find((x) => x.id === id);
      return s && (s.status !== t.status || s.statusDetail !== t.detail);
    });
    if (!changed.length) return;
    setShipments((cur) => cur.map((s) => {
      const hit = changed.find((c) => c.id === s.id);
      return hit ? { ...s, status: hit.t.status, statusDetail: hit.t.detail, statusAt: hit.t.at, where: hit.t.where, eta: hit.t.eta || s.eta } : s;
    }));
  };
  // Once per opening of the order, and only if something is still moving.
  const checkedRef = useRef(false);
  useEffect(() => {
    if (checkedRef.current) return;
    checkedRef.current = true;
    refresh(shipments);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const remove = (id) => { if (window.confirm("Take this tracking number off the order? (It doesn't cancel or refund the label.)")) setShipments((list) => list.filter((s) => s.id !== id)); };

  const btnSm = { fontSize: 12, fontWeight: 700 };

  // Customers who send us their own labels never get a Shippo label from
  // us; the box editor makes the packing info to send them instead.
  const theirLabels = !!customer?.labelsFromCustomer && !wo.goesToCustomer;
  // Their boxes are standard (each product says how many fit a box and
  // which box), so the label count and weights are known the moment the
  // order is in. Shown right away so nobody has to open the box editor.
  const autoBoxes = theirLabels ? defaultParcelsFor(wo, products) : [];
  const autoBoxCount = autoBoxes.reduce((a, p) => a + p.count, 0);
  const blocked = shipBlock(wo, customer);
  const person = customer?.contact ? customer.contact.split(" ")[0] : (customer?.company || "them");
  const endCustomer = wo.shipTo?.name || String(wo.title || "").split(" · ")[0] || "";
  const boxCount = parcels.reduce((a, p) => a + Math.max(1, Number(p.count) || 1), 0);
  const packingText = [
    `Order ${wo.customerPO || wo.number}${endCustomer ? ` for ${endCustomer}` : ""} (our ${wo.number})`,
    "",
    `${boxCount} ${boxCount === 1 ? "box" : "boxes"}:`,
    ...parcels.map((p) => `- ${Math.max(1, Number(p.count) || 1)} at ${p.length} x ${p.width} x ${p.height} in, ${p.weight} lbs each`),
    `Total ${Math.round(parcels.reduce((a, p) => a + Math.max(1, Number(p.count) || 1) * (Number(p.weight) || 0), 0))} lbs`,
    "",
    "Ships from: Ethica Wood, 27091 State Highway 49, Nevada City, CA 95959",
    "",
    "Please send the shipping labels for this order.",
  ].join("\n");
  const markAsked = () => onChange({ ...woRef.current, labelsRequestedAt: new Date().toISOString() });
  const setGoesToCustomer = (on) => {
    if (on && !window.confirm(`Only for an order that really goes to ${customer?.company} itself, like a truckload or a pickup at their yard.\n\nThis turns off the ship-to check for this order. Is that right?`)) return;
    onChange({ ...woRef.current, goesToCustomer: on });
  };

  return (
    <div className="rounded-sm p-3 mb-3" style={{ background: C.panel, border: `1px solid ${blocked ? C.redwood : C.kraftDark}` }}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="flex items-center gap-1.5" style={{ fontWeight: 800 }}><Package size={16} style={{ color: C.faint }} /> Shipping</span>
        {checking && <span style={{ fontSize: 11, color: C.faint }}>checking tracking…</span>}
        <span className="ml-auto flex gap-2">
          {mode !== "buy" && (theirLabels
            ? <Btn kind="primary" onClick={startBuy}><ClipboardList size={14} /> Packing info for {person}</Btn>
            : <Btn kind="primary" onClick={startBuy}><Truck size={14} /> Ship with Shippo</Btn>)}
          {mode === "" && <Btn onClick={() => setMode("manual")}><Plus size={14} /> {theirLabels ? `Tracking # from ${person}'s label` : "Tracking #"}</Btn>}
        </span>
      </div>

      {blocked && (
        <div className="mt-2 rounded-sm p-3" style={{ background: "#F6E3DD", border: `2px solid ${C.redwood}` }}>
          <div style={{ fontWeight: 800, color: C.redwood }}>
            <AlertTriangle size={15} className="inline mr-1" />
            Do not ship this to {customer?.company}{customer?.city ? ` in ${customer.city}` : ""}.
          </div>
          <div className="mt-1 text-sm">{blocked}</div>
          {theirLabels && autoBoxes.length > 0 && (
            <div className="mt-2 text-sm rounded-sm px-2 py-1.5" style={{ background: "#fff", border: `1px solid ${C.kraftDark}`, fontFamily: MONO }}>
              <strong>Labels needed: {autoBoxCount} {autoBoxCount === 1 ? "box" : "boxes"}</strong>
              {autoBoxes.map((p, i) => (
                <div key={i}>{p.count} at {p.length} x {p.width} x {p.height} in, {p.weight} lbs{p.count > 1 ? " each" : ""}</div>
              ))}
            </div>
          )}
          {theirLabels && wo.labelsRequestedAt && (
            <div className="mt-1 text-xs" style={{ fontFamily: MONO, color: C.faint }}>
              Packing info sent {new Date(wo.labelsRequestedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}. Waiting on {person}'s labels.
            </div>
          )}
          <label className="mt-2 flex items-start gap-2 text-xs" style={{ color: C.faint }}>
            <input type="checkbox" className="mt-0.5" checked={!!wo.goesToCustomer} onChange={(e) => setGoesToCustomer(e.target.checked)} />
            This order goes to {customer?.company} itself (a truckload or a pickup), not to one of their customers.
          </label>
        </div>
      )}
      {!blocked && wo.goesToCustomer && neverShipToCustomer(customer) && (
        <label className="mt-2 flex items-start gap-2 text-xs" style={{ color: C.warn }}>
          <input type="checkbox" className="mt-0.5" checked onChange={() => setGoesToCustomer(false)} />
          Marked as going to {customer?.company} itself. Untick if it actually goes to one of their customers.
        </label>
      )}

      {shipments.length > 0 && (
        <div className="mt-2">
          {shipments.map((s) => {
            const st = TRACK_STATUS[s.status] || TRACK_STATUS.UNKNOWN;
            const labels = s.labels?.length ? s.labels : s.labelUrl ? [{ labelUrl: s.labelUrl }] : [];
            return (
              <div key={s.id} className="py-2 flex items-start gap-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
                <span className="px-2 py-0.5 rounded-sm" style={{ background: st.color, color: "#fff", fontFamily: MONO, fontSize: 11, fontWeight: 800 }}>{st.label}</span>
                <div className="flex-1 min-w-0" style={{ fontSize: 13 }}>
                  <div>
                    <strong>{carrierLabel(s.carrier)}</strong>{s.service ? ` ${s.service}` : ""}{s.boxes > 1 ? ` · ${s.boxes} boxes` : ""}{" · "}
                    {trackingLink(s)
                      ? <a href={trackingLink(s)} target="_blank" rel="noopener noreferrer" style={{ fontFamily: MONO, textDecoration: "underline" }}>{s.trackingNumber}</a>
                      : <span style={{ fontFamily: MONO }}>{s.trackingNumber}</span>}
                  </div>
                  {(s.statusDetail || s.where || s.eta) && (
                    <div style={{ fontSize: 12, color: C.faint }}>
                      {[s.statusDetail, s.where, s.eta && s.status !== "DELIVERED" ? `ETA ${new Date(s.eta).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""].filter(Boolean).join(" · ")}
                    </div>
                  )}
                  {labels.length > 0 && (
                    <div className="mt-1 flex gap-3 flex-wrap">
                      {labels.map((l, i) => (
                        <a key={i} href={l.labelUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1" style={{ ...btnSm, color: C.redwood }}>
                          <Printer size={13} /> Label{labels.length > 1 ? ` ${i + 1}` : ""}
                        </a>
                      ))}
                    </div>
                  )}
                </div>
                <span className="flex gap-2 items-center">
                  <button onClick={() => remove(s.id)} className="opacity-40 hover:opacity-100" title="Remove"><X size={14} /></button>
                </span>
              </div>
            );
          })}
        </div>
      )}

      {mode === "manual" && (
        <div className="mt-2 flex gap-2 flex-wrap items-end">
          <Field label="Carrier" w={140}>
            <select style={inputStyle} value={manual.carrier} onChange={(e) => setManual({ ...manual, carrier: e.target.value })}>
              {CARRIERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
          <Field label="Tracking number" w={240}>
            <input style={{ ...inputStyle, fontFamily: MONO }} value={manual.trackingNumber} onChange={(e) => setManual({ ...manual, trackingNumber: e.target.value })} placeholder="1Z..." />
          </Field>
          <Btn kind="primary" onClick={addManual} disabled={!manual.trackingNumber.trim()}><Check size={14} /> Add</Btn>
          <Btn onClick={() => setMode("")}>Cancel</Btn>
        </div>
      )}

      {mode === "buy" && (
        <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontSize: 13 }}>
            <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 800, color: C.faint }}>TO </span>
            {theirLabels
              ? <span>{person} makes the label to his customer. Fill in the boxes, then send him the packing info.</span>
              : addressReady ? toLine : <span style={{ color: C.warn }}>No full address yet. {isDropShip(wo) || neverShipToCustomer(customer) ? `Fill in the end customer's ship-to address above.${neverShipToCustomer(customer) ? ` Never ${customer.company}'s own address.` : ""}` : "Add it to the customer's contact."}</span>}
          </div>
          {isBlindShip(wo, customer) && <div style={{ fontSize: 11, color: C.faint }}>Label shows {customer?.company || "the customer"} as the sender, not us.</div>}
          {!domestic && <div className="mt-1" style={{ fontSize: 12, color: C.warn }}>Outside the US needs customs forms. Buy this one on the Shippo site, then add the tracking number here.</div>}

          {bought ? (
            <div className="mt-3 rounded-sm p-3" style={{ background: "#EEF3EA", border: `1px solid ${C.moss}` }}>
              <div style={{ fontWeight: 800, color: C.moss }}><Check size={14} className="inline" /> Label bought · {carrierLabel(bought.carrier)} {bought.trackingNumber}</div>
              <div className="mt-2 flex gap-2 flex-wrap">
                {(bought.labels?.length ? bought.labels : [{ labelUrl: bought.labelUrl }]).map((l, i, arr) => (
                  <Btn key={i} kind="primary" big onClick={() => window.open(l.labelUrl, "_blank", "noopener")}><Printer size={16} /> Print label{arr.length > 1 ? ` ${i + 1}` : ""}</Btn>
                ))}
                <Btn onClick={() => { setMode(""); setBought(null); setParcels([]); }}>Done</Btn>
              </div>
            </div>
          ) : (
            <>
              <div className="mt-2">
                {parcels.some((p) => p.from) && (
                  <div className="mb-2" style={{ fontSize: 11, color: C.faint }}>
                    Filled in from each product's default box ({[...new Set(parcels.map((p) => p.from).filter(Boolean))].join(", ")}). Weights are worked out from the wood, so change anything that's packed differently.
                  </div>
                )}
                {parcels.map((p, idx) => (
                  <div key={p.key} className="flex gap-2 flex-wrap items-end mb-2">
                    <Field label={idx === 0 ? "Box" : ""} w={200}>
                      <select style={inputStyle} value={p.boxId} onChange={(e) => pickBox(p.key, e.target.value)}>
                        <option value="">{busy === "boxes" ? "Loading boxes…" : "Custom size"}</option>
                        {boxes.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                      </select>
                    </Field>
                    {["length", "width", "height"].map((k) => (
                      <Field key={k} label={idx === 0 ? `${k[0].toUpperCase()} in` : ""} w={58}>
                        <input style={{ ...inputStyle, fontFamily: MONO, padding: "6px" }} inputMode="decimal" value={p[k]} onChange={(e) => setParcel(p.key, { [k]: e.target.value, boxId: "" })} />
                      </Field>
                    ))}
                    <Field label={idx === 0 ? "Lbs each" : ""} w={70}>
                      <input style={{ ...inputStyle, fontFamily: MONO, padding: "6px" }} inputMode="decimal" value={p.weight} onChange={(e) => setParcel(p.key, { weight: e.target.value })} />
                    </Field>
                    <Field label={idx === 0 ? "How many" : ""} w={64}>
                      <input style={{ ...inputStyle, fontFamily: MONO, padding: "6px" }} inputMode="numeric" value={p.count} onChange={(e) => setParcel(p.key, { count: e.target.value })} />
                    </Field>
                    {parcels.length > 1 && <button onClick={() => { setRates(null); setParcels(parcels.filter((x) => x.key !== p.key)); }} className="opacity-40 hover:opacity-100 mb-2"><Trash2 size={15} /></button>}
                  </div>
                ))}
                <div className="flex gap-2 flex-wrap">
                  <Btn onClick={() => { setRates(null); setParcels([...parcels, { key: uid(), boxId: "", length: "", width: "", height: "", weight: "", count: 1 }]); }}><Plus size={14} /> Another box size</Btn>
                  {!theirLabels && (
                    <Btn kind="primary" onClick={getRates} disabled={!parcelsOk || !addressReady || !domestic || !!busy}>
                      {busy === "rates" ? "Getting rates…" : `Get rates${flatParcels.length > 1 ? ` for ${flatParcels.length} boxes` : ""}`}
                    </Btn>
                  )}
                  <Btn onClick={() => { setMode(""); setRates(null); }}>Cancel</Btn>
                </div>
              </div>

              {theirLabels && parcelsOk && (
                <div className="mt-3">
                  <div className="text-xs mb-1" style={{ fontFamily: MONO, color: C.faint }}>SEND THIS TO {person.toUpperCase()}</div>
                  <textarea readOnly value={packingText} style={{ ...inputStyle, fontFamily: MONO, fontSize: 12, minHeight: 170 }} onFocus={(e) => e.target.select()} />
                  <div className="mt-2 flex gap-2 flex-wrap">
                    <Btn kind="primary" onClick={() => { navigator.clipboard?.writeText(packingText); markAsked(); }}><ClipboardList size={14} /> Copy</Btn>
                    {customer?.email && (
                      <Btn onClick={() => {
                        markAsked();
                        window.location.href = `mailto:${customer.email}?subject=${encodeURIComponent(`Shipping labels for ${wo.customerPO || wo.number}${endCustomer ? ` - ${endCustomer}` : ""}`)}&body=${encodeURIComponent(packingText)}`;
                      }}><Mail size={14} /> Email {person}</Btn>
                    )}
                  </div>
                  <div className="mt-2 text-xs" style={{ color: C.faint }}>When his labels come back, print them and add their tracking numbers with "Tracking # from {person}'s label". The order can't be marked shipped until then.</div>
                </div>
              )}
              {rates && (
                <div className="mt-3">
                  {rates.length === 0 && <div style={{ fontSize: 13, color: C.warn }}>No rates came back for this address and box.{messages.length ? " Shippo says:" : ""}</div>}
                  {flatParcels.length > 1 && <div className="mb-1" style={{ fontSize: 11, color: C.faint }}>No USPS here: it can't ship several boxes as one shipment.</div>}
                  {messages.length > 0 && rates.length === 0 && <ul className="text-xs mt-1" style={{ color: C.faint }}>{messages.map((m, i) => <li key={i}>{m}</li>)}</ul>}
                  {rates.map((r) => (
                    <button
                      key={r.id} onClick={() => buy(r)} disabled={!!busy}
                      className="w-full flex items-center gap-3 px-3 py-2 mb-1.5 rounded-sm text-left"
                      style={{ background: "#fff", border: `1px solid ${C.kraftDark}`, opacity: busy && busy !== r.id ? 0.5 : 1 }}
                    >
                      <span style={{ fontFamily: MONO, fontWeight: 800, fontSize: 15, minWidth: 72 }}>${r.amount.toFixed(2)}</span>
                      <span className="flex-1 min-w-0" style={{ fontSize: 13 }}>
                        <strong>{carrierLabel(r.carrier)}</strong> {r.service}
                        {r.tags.includes("CHEAPEST") && <span style={{ fontSize: 10, fontFamily: MONO, color: C.moss, fontWeight: 800 }}> CHEAPEST</span>}
                        {r.tags.includes("FASTEST") && <span style={{ fontSize: 10, fontFamily: MONO, color: C.gold, fontWeight: 800 }}> FASTEST</span>}
                      </span>
                      <span style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
                        {busy === r.id ? "Buying…" : r.days != null ? `${r.days} day${r.days === 1 ? "" : "s"}` : ""}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {err && <div className="mt-2 text-sm" style={{ color: C.redwood }}><AlertTriangle size={13} className="inline mr-1" />{err}</div>}
      {isShopifyWorkOrder(wo) && <ShopifySyncNote wo={wo} onChange={onChange} />}
    </div>
  );
}

// Shopify orders: after tracking is saved, Ops fulfills the store order
// and emails the buyer. This line is how the crew sees whether that landed.
function ShopifySyncNote({ wo, onChange }) {
  const woRef = useRef(wo);
  woRef.current = wo;
  const [busy, setBusy] = useState(false);
  const tracking = shopifyTrackingKey(wo);
  const sync = wo.shopifySync || {};
  const send = async () => {
    setBusy(true);
    try {
      const d = await gnwsApi("/api/shopify-fulfill", { workOrderId: wo.id, workOrder: woRef.current, force: true });
      onChange({ ...woRef.current, shopifySync: d.shopifySync, ...(d.shopifyOrderId ? { shopifyOrderId: d.shopifyOrderId } : {}) });
    } catch (e) {
      onChange({
        ...woRef.current,
        shopifySync: { status: "error", tracking, at: new Date().toISOString(), message: e.message || "Couldn't reach Shopify." },
      });
    } finally { setBusy(false); }
  };
  let text = "Tracking goes to Shopify automatically when it's saved.";
  let color = C.faint;
  if (!tracking) text = "Add a tracking number and it will be sent to Shopify.";
  else if (sync.status === "synced" && sync.tracking === tracking) {
    text = `Shopify has this tracking${sync.at ? ` · ${new Date(sync.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}.`;
    color = C.moss;
  } else if (sync.status === "error") {
    text = sync.message || "Shopify didn't take the tracking number.";
    color = C.redwood;
  } else if (sync.status === "skipped" && sync.message) {
    text = sync.message;
  } else if (tracking) {
    text = "Shopify doesn't have this tracking number yet.";
    color = C.warn;
  }
  return (
    <div className="mt-2 flex items-start gap-2 flex-wrap" style={{ fontSize: 12, color }}>
      <span className="flex-1 min-w-0">{busy ? "Sending tracking to Shopify…" : text}</span>
      {tracking && (sync.status !== "synced" || sync.tracking !== tracking) && (
        <Btn onClick={send} disabled={busy}>{sync.status === "error" ? "Try Shopify again" : "Send tracking to Shopify"}</Btn>
      )}
    </div>
  );
}

/* ---------------- Unit tracker ----------------
   On big orders sold by the unit (J.B. Walls' 18 units of 185, say) the crew
   taps "+ Unit built" as each unit gets finished, and a little truck fills
   up cell by cell like a battery. Small parcel orders don't get it: it shows
   on its own once a line is at least two units, and can be switched on or
   off per order (wo.trackUnits).

   Each built unit is a row in wo.unitLog with its line and board count (a
   short unit counts as part of a cell). There's no list of who added what,
   and it stays out of the order history (Leo: just noise); the − button
   takes off the last one after a mistaken tap. It's only a counter: stock
   still moves through the milling and sorting steps, so it isn't counted
   twice. */
function unitBoardsFor(product) {
  return Number(product?.boardsPerUnit) || standardBoardsPerUnit(product) || 0;
}
function unitTargets(wo, products) {
  return (wo.lines || []).map((line) => {
    const product = products.find((p) => p.id === line.productId);
    const bpu = unitBoardsFor(product);
    if (!product || !(bpu > 0) || !(Number(line.qtySF) > 0)) return null;
    const exact = convertQty(product, line.qtySF, "sf", "pallet");
    if (!(exact > 0)) return null;
    return { line, product, bpu, exact, target: Math.max(1, Math.round(exact)) };
  }).filter(Boolean);
}
function tracksUnits(wo, products) {
  if (wo.trackUnits === false) return false;
  const t = unitTargets(wo, products);
  if (!t.length) return false;
  return wo.trackUnits === true || t.some((x) => x.exact >= 2);
}
// Built so far on one line, in units (a 150-board unit of 300 is half).
function unitsBuilt(wo, lineId, bpu) {
  return (wo.unitLog || []).filter((u) => u.lineId === lineId)
    .reduce((s, u) => s + (bpu > 0 ? Math.min(1, (Number(u.boards) || bpu) / bpu) : 1), 0);
}
function unitProgress(wo, products) {
  const t = unitTargets(wo, products);
  const cells = [];
  t.forEach((x) => {
    const built = (wo.unitLog || []).filter((u) => u.lineId === x.line.id)
      .map((u) => (x.bpu > 0 ? Math.min(1, (Number(u.boards) || x.bpu) / x.bpu) : 1));
    for (let i = 0; i < Math.max(x.target, built.length); i++) cells.push(built[i] ?? 0);
  });
  const done = cells.reduce((s, f) => s + f, 0);
  return { cells, done, total: t.reduce((s, x) => s + x.target, 0) };
}

function UnitTracker({ wo, products, me, onChange }) {
  const targets = unitTargets(wo, products);
  const on = tracksUnits(wo, products);
  const [partialFor, setPartialFor] = useState(null);
  const [partialBoards, setPartialBoards] = useState("");
  // The add buttons fold away under the truck; the truck is always showing.
  const [open, setOpen] = useState(false);
  if (!targets.length) return null;

  const log = wo.unitLog || [];
  const add = (x, boards) => {
    // Next number after the highest, so a removed unit's number isn't reused.
    const n = log.filter((u) => u.lineId === x.line.id).reduce((m, u) => Math.max(m, Number(u.n) || 0), 0) + 1;
    onChange({ unitLog: [...log, { id: uid(), lineId: x.line.id, n, boards: boards || x.bpu, by: me || "", at: new Date().toISOString() }] });
  };
  // Undo a mistaken tap: takes off the newest unit on that line.
  const removeLast = (x) => {
    const mine = log.filter((u) => u.lineId === x.line.id);
    if (!mine.length) return;
    const last = mine.reduce((a, b) => (String(b.at) > String(a.at) ? b : a));
    onChange({ unitLog: log.filter((u) => u.id !== last.id) });
  };

  // Orders that don't track units show nothing up top. "Track units" sits
  // with the buttons at the bottom of the order instead.
  if (!on) return null;

  const prog = unitProgress(wo, products);

  return (
    <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
      <button className="w-full text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="flex items-center gap-1.5" style={{ fontWeight: 800, fontSize: 15 }}>
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />} Units
          </div>
          <div style={{ fontFamily: MONO, fontSize: 13, fontWeight: 800, color: prog.done >= prog.total ? C.gold : C.moss }}>
            {num(prog.done, prog.done % 1 ? 1 : 0)} of {prog.total} built{prog.done >= prog.total ? " · full load!" : ""}
          </div>
        </div>
        <UnitTruck cells={prog.cells} height={70} maxWidth={600} />
        {!open && <div className="mt-1 text-xs" style={{ color: C.faint }}>Tap to add units</div>}
      </button>
      {open && <div className="mt-3">

      <div className="space-y-2">
        {targets.map((x) => {
          const built = unitsBuilt(wo, x.line.id, x.bpu);
          return (
            <div key={x.line.id} className="px-3 py-2 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span style={{ fontFamily: MONO, fontWeight: 800 }}>{x.product.sku}</span>
                  <span className="ml-2 text-sm" style={{ color: C.faint }}>{num(built, built % 1 ? 1 : 0)} of {x.target} units</span>
                </div>
                <div className="flex items-center gap-2">
                  {built > 0 && (
                    <button onClick={() => removeLast(x)} title="Take off the last unit (a mistaken tap)"
                      className="rounded-sm flex items-center justify-center" style={{ border: `1px solid ${C.kraftDark}`, width: 38, height: 38, fontFamily: MONO, fontWeight: 800, fontSize: 18 }}>
                      −
                    </button>
                  )}
                  <button className="text-xs underline" style={{ color: C.faint }}
                    onClick={() => { setPartialFor(partialFor === x.line.id ? null : x.line.id); setPartialBoards(""); }}>
                    Short unit
                  </button>
                  <button onClick={() => add(x)} className="rounded-sm flex items-center gap-1"
                    style={{ background: C.moss, color: "#fff", fontFamily: MONO, fontWeight: 800, fontSize: 14, padding: "10px 14px" }}>
                    <Plus size={15} /> Unit built
                  </button>
                </div>
              </div>
              {partialFor === x.line.id && (
                <div className="mt-2 flex items-end gap-2">
                  <Field label={`Boards in it (a full unit is ${x.bpu})`}>
                    <input type="number" min="1" inputMode="numeric" autoFocus style={{ ...inputStyle, width: 120, textAlign: "right", fontFamily: MONO }}
                      value={partialBoards} onChange={(e) => setPartialBoards(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && Number(partialBoards) > 0) { add(x, Number(partialBoards)); setPartialFor(null); } }} />
                  </Field>
                  <Btn kind="primary" disabled={!(Number(partialBoards) > 0)} onClick={() => { add(x, Number(partialBoards)); setPartialFor(null); }}>Add short unit</Btn>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <button className="mt-3 text-xs underline" style={{ color: C.faint }} onClick={() => onChange({ trackUnits: false })}>Stop tracking units on this order</button>
      </div>}
    </div>
  );
}

/* ---------------- Driver page for an outbound load ----------------
   The office makes a private link here and texts it to the driver. It
   opens delivery.html on his phone: where it's going, who to call, what's
   on the truck, a button to text the receiver his ETA, and photos and a
   signature at the drop. What he records comes back onto this order
   (wo.delivery) and shows here. See src/delivery.js. */
const dClock = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
function deliveryStatus(wo) {
  const d = wo.delivery || {};
  if (d.deliveredAt) return `Delivered ${dClock(d.deliveredAt)}`;
  if (d.textedAt) return d.eta ? `On the way, ETA ${dClock(d.eta)}` : "On the way";
  if (wo.driverLink?.active) return "Link sent";
  return "";
}

// Drivers we've texted a link to before, kept in the shared settings
// (goals.drivers) so their numbers live in the data, not in this code.
const sameDriver = (a, b) => String(a?.phone || "").replace(/\D/g, "") === String(b?.phone || "").replace(/\D/g, "");

function DriverPageModal({ wo, customer, products, me, drivers = [], onDriversChange, onChange, onClose }) {
  useBackLayer(true, onClose);
  const link = wo.driverLink?.active ? wo.driverLink : null;
  const dest = deliveryView(wo, customer, products, {}, null).to;
  const [contact, setContact] = useState(link?.contact?.name ?? dest.contact ?? "");
  const [phone, setPhone] = useState(link?.contact?.phone ?? dest.phone ?? "");
  const [note, setNote] = useState(link?.note || "");
  // Which driver: one of the known ones by position, "new" to type one in, or "" for none yet.
  const knownAt = link?.driverPhone ? drivers.findIndex((x) => sameDriver(x, { phone: link.driverPhone })) : -1;
  const [driverPick, setDriverPick] = useState(knownAt >= 0 ? String(knownAt) : link?.driverPhone || !drivers.length ? "new" : "");
  const [newName, setNewName] = useState(knownAt < 0 ? link?.driverName || "" : "");
  const [newPhone, setNewPhone] = useState(knownAt < 0 ? link?.driverPhone || "" : "");
  const picked = driverPick === "new" ? { name: newName.trim(), phone: newPhone.trim() } : drivers[Number(driverPick)] || { name: "", phone: "" };
  const driverPhone = picked.phone || "";
  // A driver typed in for the first time joins the list, so next time he's in the dropdown.
  const rememberDriver = () => {
    if (driverPick !== "new" || !picked.name || !picked.phone || !onDriversChange) return;
    if (drivers.some((x) => sameDriver(x, picked))) return;
    onDriversChange([...drivers, picked]);
    setDriverPick(String(drivers.length));
  };
  const forgetDriver = () => {
    const x = drivers[Number(driverPick)];
    if (!x || !confirm(`Take ${x.name} off the list of drivers?`)) return;
    onDriversChange(drivers.filter((_, i) => i !== Number(driverPick)));
    setDriverPick("");
  };
  const [copied, setCopied] = useState(false);
  const [preview, setPreview] = useState(false);
  const url = link ? deliveryUrl(window.location.origin, link.token) : "";
  const d = wo.delivery || {};

  const details = { contact: { name: contact.trim(), phone: phone.trim() }, note: note.trim(), driverName: picked.name || "", driverPhone };
  const changed = link && JSON.stringify({ contact: link.contact || {}, note: link.note || "", driverName: link.driverName || "", driverPhone: link.driverPhone || "" }) !== JSON.stringify(details);
  const make = () => { rememberDriver(); onChange({ driverLink: { token: newDeliveryToken(), active: true, createdAt: new Date().toISOString(), by: me || "", ...details } }); };
  const saveDetails = () => { rememberDriver(); onChange({ driverLink: { ...link, ...details } }); };
  const turnOff = () => { if (confirm("Turn off this driver link? It stops working on his phone. What he's recorded stays on the order.")) onChange({ driverLink: { ...wo.driverLink, active: false } }); };
  const copy = async () => { try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { prompt("Copy this link:", url); } };
  const textIt = () => {
    rememberDriver();
    if (changed) saveDetails();
    const body = `${picked.name ? `Hi ${picked.name.split(" ")[0]}, here's y` : "Y"}our delivery page for ${dest.company || "today's load"}: ${url}`;
    const a = document.createElement("a");
    a.href = `sms:${String(driverPhone).replace(/[^\d+]/g, "")}?&body=${encodeURIComponent(body)}`;
    a.click();
  };
  const truck = useTruckSetting();
  const view = deliveryView(wo, customer, products, {}, link || details, truck);

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-lg mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div>
            <div style={{ fontWeight: 800, fontSize: 16 }}>Driver page</div>
            <div style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>{wo.number} · to {dest.company || "the customer"}</div>
          </div>
          <CloseBtn onClose={onClose} />
        </div>

        <div className="text-sm mb-4" style={{ color: C.faint }}>
          A private page for the driver's phone: the address, who to call, what's on the truck, a button to text the receiver his ETA, and photos and a signature at the drop. No prices.
        </div>

        {!dest.full && (
          <div className="text-sm mb-3 px-3 py-2 rounded-sm" style={{ background: "#F6E7D6", color: C.warn }}>
            There's no delivery address on this order or its customer yet. Add one before sending the link.
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 mb-2">
          <Field label="Receiving contact"><input style={inputStyle} value={contact} onChange={(e) => setContact(e.target.value)} placeholder="Who takes the load" /></Field>
          <Field label="Their phone (gets the ETA text)"><input style={inputStyle} value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" /></Field>
        </div>
        <Field label="Note for the driver">
          <textarea style={{ ...inputStyle, minHeight: 60 }} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Gate code, forklift on site, call 30 min ahead..." />
        </Field>
        <div className="mt-2">
          <Field label="Driver (gets the link by text)">
            <select style={inputStyle} value={driverPick} onChange={(e) => setDriverPick(e.target.value)}>
              <option value="">Pick a driver</option>
              {drivers.map((x, i) => <option key={i} value={String(i)}>{x.name}{x.phone ? ` · ${x.phone}` : ""}</option>)}
              <option value="new">New driver...</option>
            </select>
          </Field>
          {driverPick === "new" && (
            <div className="grid grid-cols-2 gap-2 mt-2">
              <Field label="Name"><input style={inputStyle} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Driver's name" /></Field>
              <Field label="Phone"><input style={inputStyle} value={newPhone} onChange={(e) => setNewPhone(e.target.value)} inputMode="tel" /></Field>
            </div>
          )}
          {driverPick === "new" && newName.trim() && newPhone.trim() && <div className="text-xs mt-1" style={{ color: C.faint }}>He'll be added to the list for next time.</div>}
          {driverPick !== "" && driverPick !== "new" && <button className="text-xs underline mt-1" style={{ color: C.faint }} onClick={forgetDriver}>Take him off the list</button>}
        </div>

        {!link ? (
          <div className="mt-4 flex gap-2 flex-wrap">
            <Btn kind="primary" big onClick={make}><Truck size={16} /> Make the driver link</Btn>
            <Btn big onClick={() => setPreview(!preview)}><ExternalLink size={14} /> {preview ? "Hide preview" : "Preview his page"}</Btn>
          </div>
        ) : (
          <div className="mt-4 space-y-2">
            {changed && <Btn kind="primary" onClick={saveDetails}><Check size={14} /> Save changes to his page</Btn>}
            <div className="flex gap-2 items-center">
              <input readOnly style={{ ...inputStyle, fontFamily: MONO, fontSize: 12 }} value={url} onFocus={(e) => e.target.select()} />
              <Btn onClick={copy}><Copy size={14} /> {copied ? "Copied" : "Copy"}</Btn>
            </div>
            <div className="flex gap-2 flex-wrap">
              <Btn kind="primary" onClick={textIt} disabled={!driverPhone} title={driverPhone ? "" : "Pick a driver first"}><Mail size={14} /> Text it to {picked.name ? picked.name.split(" ")[0] : "the driver"}</Btn>
              <Btn onClick={() => setPreview(!preview)}><ExternalLink size={14} /> {preview ? "Hide preview" : "Preview his page"}</Btn>
              <Btn onClick={turnOff}><X size={14} /> Turn off the link</Btn>
            </div>
          </div>
        )}

        {(d.textedAt || d.deliveredAt || (d.photos || []).length > 0 || d.sig) && (
          <div className="mt-5 pt-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
            <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint, letterSpacing: "0.08em", marginBottom: 6 }}>FROM THE DRIVER</div>
            <div className="text-sm space-y-1">
              {d.leftAt && <div>Left at {dClock(d.leftAt)}</div>}
              {d.textedAt && <div>Texted the ETA at {dClock(d.textedAt)}{d.eta ? `: arriving about ${dClock(d.eta)}` : ""}</div>}
              {d.deliveredAt && <div style={{ color: C.moss, fontWeight: 700 }}>Delivered at {dClock(d.deliveredAt)}{d.signer ? `, received by ${d.signer}` : ""}</div>}
              {d.driverNote && <div>Driver's note: {d.driverNote}</div>}
            </div>
            {(d.photos || []).length > 0 && (
              <div className="flex flex-wrap gap-2 mt-2">
                {d.photos.map((p, i) => <a key={p.url} href={p.url} target="_blank" rel="noreferrer"><img src={p.url} alt={`Delivery photo ${i + 1}`} style={{ height: 72, width: 72, objectFit: "cover", borderRadius: 4 }} /></a>)}
              </div>
            )}
            {d.sig && <img src={d.sig} alt="Receiver's signature" className="mt-2" style={{ height: 80, background: C.paper, border: `1px solid ${C.kraft}`, borderRadius: 4 }} />}
          </div>
        )}

        {preview && (
          <div className="mt-4" style={{ border: `1px solid ${C.kraftDark}`, borderRadius: 6, overflow: "hidden" }}>
            <DeliveryView view={view} progress={d} preview />
          </div>
        )}
      </div>
    </div>
  );
}

function WorkOrderDetail({ me, onCreateProduct, wo, customers, products, goals, onGoalsChange, sortLog, history, onLog, updates, sender, onCustomerUpdate, onScheduleMe, onChange, onDelete, onBack, team, whoWorking, setWhoWorking, onAddTeamMember, onUpdateCustomerSpec, onStopAndLog, onUpdateSort, runs = [], workOrders = [] }) {
  const customer = customers.find((c) => c.id === wo.customerId);
  const update = (patch) => onChange({ ...wo, ...patch });
  const [bolOpen, setBolOpen] = useState(false);
  const [woPrintOpen, setWoPrintOpen] = useState(false);
  const [palletModalOpen, setPalletModalOpen] = useState(false);
  const [slipOpen, setSlipOpen] = useState(false);
  const [printLabels, setPrintLabels] = useState(null);
  const [startWorkOpen, setStartWorkOpen] = useState(false);
  const [driverOpen, setDriverOpen] = useState(false);
  const session = useWorkSession({ target: wo, kind: "wo", onSessionsChange: (patch) => onChange({ ...wo, ...patch }), onStopAndLog, onEvent: onLog });
  const openRunsFor = (lineId) => runs.filter((r) => r.status !== "done" && (r.lines || []).some((rl) => rl.woId === wo.id && rl.lineId === lineId));
  const labelCount = printLabels?.length || 0;
  const labelsText = `${labelCount} pallet label${labelCount === 1 ? "" : "s"}`;
  usePrintLog(
    woPrintOpen ? "Printed the work order"
      : bolOpen ? "Printed the bill of lading"
      : slipOpen ? "Printed the packing slip"
      : labelCount ? `Printed ${labelsText}` : "",
    onLog,
  );

  const updateLine = (lineId, patch) => {
    const lines = wo.lines.map((l) => (l.id === lineId ? { ...l, ...patch } : l));
    const patchOut = { lines };
    // Keeps the number's product suffix in sync with the lines — but only
    // as long as it still exactly matches what we generated last time.
    // The moment someone types something else into the number field by
    // hand, this stops following along; there's no reliable way to tell
    // "our old suffix, now stale" from "a name someone typed on purpose."
    const m = WO_NUMBER_BASE_RE.exec(wo.number || "");
    if (m) {
      const base = m[1];
      const currentSuffix = m[2] ? m[2].slice(1) : "";
      const priorSuffix = productSuffix(wo.lines, products);
      if (currentSuffix === priorSuffix) {
        const nextSuffix = productSuffix(lines, products);
        patchOut.number = nextSuffix ? `${base}-${nextSuffix}` : base;
      }
    }
    update(patchOut);
  };
  const removeLine = (lineId) => update({ lines: wo.lines.filter((l) => l.id !== lineId) });
  const updateLineSpec = (line, patch) => updateLine(line.id, { spec: { ...(line.spec || {}), ...patch } });
  const addLine = () => update({
    lines: [...(wo.lines || []), {
      id: uid(), productId: "", desc: "",
      qtySF: "",
      displayUnit: "sf",
      done: false, note: "",
      steps: defaultSteps(),
    }],
  });

  // Stamp when it actually shipped. The ship date on the order is a plan;
  // without this there's no record of what really happened, so on-time
  // performance can only ever compare one guess against another.
  const reopen = () => update({ status: "not_started", shippedAt: "" });


  return (
    <div className="max-w-3xl mx-auto">
      <div className="flex items-center justify-between mb-4">
        <Btn onClick={onBack}><ChevronLeft size={14} /> All work orders</Btn>
      </div>

      {wo.archived && (
        <div className="rounded-sm p-3 mb-4 flex items-center justify-between gap-3 flex-wrap" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
          <span className="text-sm flex items-center gap-1.5">
            <Archive size={14} style={{ color: C.faint }} /> Archived, so it's off the board.
          </span>
          {/* Put back by hand stays put: keepOnBoard stops the weekly
              sweep from taking it off again. */}
          <Btn onClick={() => update({ archived: false, keepOnBoard: true })}><RotateCcw size={13} /> Put back on the board</Btn>
        </div>
      )}

      <CustomerUpdatesPanel updates={updates} customers={customers} products={products} sender={sender} onHandled={onCustomerUpdate} />

      {/* Kept tight on purpose: the crew needs the job, who it's for, where
          it goes and when, then the buttons. Everything else lives below. */}
      <div className="rounded-sm p-3 mb-3" style={{ background: C.ink, color: "#fff" }}>
        <div className="flex items-center gap-2">
          <input
            style={{ ...inputStyle, background: "#2a241d", color: "#fff", borderColor: "#4a423a", fontSize: 17, fontWeight: 800, padding: "2px 6px", flex: 1, minWidth: 0 }}
            value={wo.title || ""} onChange={(e) => update({ title: e.target.value })}
            placeholder={woTitle(wo) || "Job title (shows on the board)"}
            title="Job title, what the board shows"
          />
          <WoStar wo={wo} onToggle={() => update({ starred: !wo.starred })} size={20} />
        </div>
        <div className="mt-1.5 flex items-center gap-x-3 gap-y-1 flex-wrap">
          {customer ? (
            <button onClick={() => update({ customerId: "" })} className="text-left" title="Click to change customer">
              <span style={{ fontSize: 15, fontWeight: 700 }}>{customer.company}</span>
              {customer.contact ? <span style={{ fontSize: 12, color: C.kraftDark }}> · {customer.contact}</span> : null}
            </button>
          ) : (
            <select
              style={{ ...inputStyle, background: "#2a241d", color: "#fff", borderColor: "#4a423a", maxWidth: 240, padding: "2px 6px" }}
              value={wo.customerId} onChange={(e) => update({ customerId: e.target.value })}
            >
              <option value="">— Assign customer —</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.company}</option>)}
            </select>
          )}
          <input
            style={{ ...inputStyle, background: "transparent", color: C.kraftDark, borderColor: "#4a423a", fontFamily: MONO, fontSize: 12, fontWeight: 700, padding: "1px 5px", width: 250, maxWidth: "100%" }}
            value={wo.number} onChange={(e) => update({ number: e.target.value })}
            title="Work order number"
          />
        </div>
        <div className="mt-1.5 flex items-center gap-2 flex-wrap">
          <select
            style={{ ...inputStyle, background: STATUS_COLOR[wo.status] || "#2a241d", color: "#fff", borderColor: "#6a6058", fontFamily: MONO, fontWeight: 800, fontSize: 12, padding: "2px 6px", maxWidth: 160 }}
            value={wo.status || "not_started"}
            onChange={(e) => {
              const why = e.target.value === "shipped" ? shipBlock(wo, customer) : "";
              let labelsOn = false;
              if (why && labelsAreTheOnlyBlock(wo, customer)) {
                if (!askLabelsOn(wo, customer)) return;
                labelsOn = true;
              } else if (why) { window.alert(`This can't be marked shipped yet.\n\n${why}`); return; }
              update({
                ...(labelsOn ? { labelsOn: true } : {}),
                status: e.target.value,
                ...(e.target.value === "shipped" ? { shippedAt: wo.shippedAt || new Date().toISOString() } : { shippedAt: "" }),
              });
            }}
            title="Where this job is in the shop"
          >
            {STATUS_FLOW.map((st) => <option key={st} value={st}>{STATUS_LABEL[st]}</option>)}
          </select>
          <select
            style={{ ...inputStyle, background: "#2a241d", color: C.kraftDark, borderColor: "#4a423a", fontSize: 12, padding: "2px 6px", maxWidth: 200 }}
            value={wo.brand || DEFAULT_BRAND} onChange={(e) => update({ brand: e.target.value })}
            title="Which company this order prints under"
          >
            {Object.entries(BRANDS).map(([key, b]) => <option key={key} value={key}>{b.label}</option>)}
          </select>
          {wo.quoteId ? (
            <a
              href={`${OFFICE_URL}/?quote=${wo.quoteId}`} target="_blank" rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs hover:opacity-70"
              style={{ fontFamily: MONO, color: C.kraftDark }}
            >
              <ExternalLink size={11} /> Quote
            </a>
          ) : null}
        </div>

        {/* Where it's going, on one line. On a drop ship that's the end
            customer, never the distributor's own address. */}
        {isDropShip(wo) ? (
          <div className="mt-2 pt-2 flex items-start gap-1.5" style={{ borderTop: "1px solid #4a423a", fontSize: 13, lineHeight: 1.4 }}>
            <Truck size={14} style={{ color: C.gold, marginTop: 2, flexShrink: 0 }} />
            <div>
              <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 800, color: C.gold }}>{isBlindShip(wo, customer) ? "DROP SHIP TO " : "SHIP TO "}</span>
              {shipToLines(wo.shipTo).length
                ? <span>{shipToLines(wo.shipTo).join(", ")}</span>
                : <span style={{ color: C.warn }}>no address yet, fill it in below</span>}
              {wo.customerPO ? <span style={{ fontFamily: MONO, fontSize: 11, color: C.kraftDark }}> · PO # {wo.customerPO}</span> : null}
              {isBlindShip(wo, customer) && <span style={{ fontSize: 11, color: C.kraftDark }}> · not to {customer?.company || "the customer"}</span>}
            </div>
          </div>
        ) : (customer?.address || customer?.city) ? (
          <div className="mt-2 pt-2 flex items-start gap-1.5" style={{ borderTop: "1px solid #4a423a", fontSize: 13, lineHeight: 1.4 }}>
            <MapPin size={14} style={{ color: C.kraftDark, marginTop: 2, flexShrink: 0 }} />
            <span>
              {[customer.address, [customer.city, customer.state, customer.zip].filter(Boolean).join(", "), customer.country && customer.country !== "USA" ? customer.country : ""].filter(Boolean).join(", ")}
            </span>
          </div>
        ) : (
          <div className="mt-2 pt-2 text-xs" style={{ borderTop: "1px solid #4a423a", color: C.warn }}>
            <AlertTriangle size={12} className="inline mr-1" /> No address on file for this customer.
          </div>
        )}

        <WoTimers wo={wo} />

        <div className="mt-2 flex gap-2 flex-wrap">
          <WorkSessionBar session={session} onStartClick={() => setStartWorkOpen(true)} canStart={ACTIVE_WO_STATUSES.includes(wo.status)} />
          {/* Ero dropped "Push Through to Shipped" here (Oct 29): an order
              moves to Shipped from its status, the board, or a bought label. */}
          {wo.status === "shipped" && (
            <Btn kind="ghost" onClick={reopen}>
              <span>↺ Reopen</span>
            </Btn>
          )}
        </div>
      </div>

      {/* Right under the header, so progress is the first thing you see. */}
      <UnitTracker wo={wo} products={products} me={me || whoWorking} onChange={update} />

      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex flex-wrap gap-3">
          <Field label="Ready by" w={160}><input type="date" style={inputStyle} value={wo.readyByDate || ""} onChange={(e) => update({ readyByDate: e.target.value })} /></Field>
          <Field label="Ship date" w={160}><input type="date" style={inputStyle} value={wo.shipDate || ""} onChange={(e) => update({ shipDate: e.target.value })} /></Field>
          <Field label="Ship time" w={120}><input type="time" style={inputStyle} value={wo.shipTime || ""} onChange={(e) => update({ shipTime: e.target.value })} /></Field>
          <Field label="Ship via" w={160}><input style={inputStyle} value={wo.shipVia || ""} onChange={(e) => update({ shipVia: e.target.value })} placeholder="Dry van, pickup…" /></Field>
        </div>
        <div className="mt-3">
          <Field label="Assigned to">
            <AssigneePicker team={team} value={wo.assignees} me={me} onChange={(assignees) => update({ assignees })} />
          </Field>
        </div>
        <Field label="General notes">
          <textarea style={{ ...inputStyle, minHeight: 70, marginTop: 8 }} value={wo.notes || ""} onChange={(e) => update({ notes: e.target.value })} placeholder="Anything the crew needs to know…" />
        </Field>
      </div>

      <DropShipPanel record={wo} customer={customer} onChange={update} />

      <div className="rounded-sm overflow-hidden mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
          <span style={{ fontWeight: 800 }}>What to pull / make</span>
        </div>
        {(wo.lines || []).length === 0 && (
          <div className="px-4 py-6 text-center text-sm" style={{ color: C.faint }}>No line items yet.</div>
        )}
        {(wo.lines || []).map((line) => {
          const p = products.find((x) => x.id === line.productId);
          const displayUnit = line.displayUnit || "sf";
          return (
            <div key={line.id} className="px-3 py-3 flex items-start gap-2" style={{ borderBottom: `1px solid ${C.kraft}`, background: line.done ? C.paper : "transparent" }}>
              <button
                onClick={() => updateLine(line.id, { done: !line.done })}
                title={line.done ? "Done. Tap to undo" : "Tap when this line is pulled or made"}
                className="shrink-0 mt-2.5 flex items-center justify-center rounded-sm"
                style={{ width: 18, height: 18, border: `1.5px solid ${line.done ? C.moss : C.kraftDark}`, background: line.done ? C.moss : "transparent" }}
              >
                {line.done && <Check size={12} color="#fff" />}
              </button>
              <div className="flex-1 min-w-0">
                <ProductPicker
                  products={products.filter((pr) => !isArchivedProduct(pr) || pr.id === line.productId)}
                  value={line.productId}
                  extra={[["", "Custom / describe below…"]]}
                  onCreateProduct={onCreateProduct}
                  style={{ marginBottom: 4 }}
                  onChange={(id, made) => {
                    const newProduct = products.find((pr) => pr.id === id) || made;
                    // Switching to another size (CHP-848 to CHP-856, say) keeps the
                    // count the line is shown in, 5 units or 10 boxes, and works the
                    // square feet out again for the new size, rather than keeping
                    // the old square feet and quietly changing the board count.
                    const unit = line.displayUnit || "sf";
                    const keepUnit = !isService(newProduct) && unit !== "sf" && p && newProduct
                      && unitsFor(p).includes(unit) && unitsFor(newProduct).includes(unit) && hasSF(newProduct);
                    const count = keepUnit ? convertQty(p, Number(line.qtySF) || 0, "sf", unit) : null;
                    updateLine(line.id, {
                      productId: id,
                      displayUnit: isService(newProduct) ? canonicalUnitFor(newProduct) : keepUnit ? unit : "sf",
                      ...(keepUnit ? { qtySF: Math.round(convertQty(newProduct, count, unit, "sf") * 100) / 100 } : {}),
                      steps: newProduct?.steps ? { ...newProduct.steps } : defaultSteps(),
                    });
                  }}
                />
                {!line.productId && (
                  <input style={{ ...inputStyle, marginBottom: 4 }} placeholder="Describe item" value={line.desc || ""} onChange={(e) => updateLine(line.id, { desc: e.target.value })} />
                )}
                {/* Items with square feet get the linked SF / planks / boxes
                    boxes; anything else (installs, paint, plain counts)
                    keeps the single quantity box. */}
                {lineCounts(p, line.qtySF) ? (
                  <LineMath
                    product={p} qtySF={line.qtySF} products={products}
                    onChange={(v) => updateLine(line.id, { qtySF: v })}
                    displayUnit={displayUnit} onDisplayUnitChange={(u) => updateLine(line.id, { displayUnit: u })}
                  />
                ) : (
                  <UnitSwitchInput
                    product={p}
                    value={line.qtySF}
                    canonicalUnit="sf"
                    onChange={(v) => updateLine(line.id, { qtySF: v })}
                    displayUnit={displayUnit}
                    onDisplayUnitChange={(u) => updateLine(line.id, { displayUnit: u })}
                    width={110}
                  />
                )}
                <input className="mt-2" style={inputStyle} placeholder="Note for this line" value={line.note || ""} onChange={(e) => updateLine(line.id, { note: e.target.value })} />

                {/* Spec lives on the line, not the customer. One order can mix
                    items with completely different requirements, and a
                    customer-wide spec both hid that and quietly rewrote every
                    other order for the same customer when edited. */}
                <div className="mt-2 rounded-sm" style={{ background: "#FBF6EC", border: `1px solid ${C.gold}` }}>
                  <button
                    onClick={() => updateLine(line.id, { specOpen: !line.specOpen })}
                    className="w-full flex items-center justify-between px-3 py-2 text-left"
                  >
                    <span className="flex items-center gap-1.5" style={{ fontWeight: 700, fontSize: 12, color: C.gold }}>
                      <ClipboardList size={13} /> Spec for this item
                    </span>
                    <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
                      {specSummary(line.spec) || "none set"} {line.specOpen ? "▲" : "▼"}
                    </span>
                  </button>
                  {line.specOpen && (
                    <div className="px-3 pb-3">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Field label="Min size"><input style={inputStyle} value={line.spec?.minSize || ""} onChange={(e) => updateLineSpec(line, { minSize: e.target.value })} placeholder='e.g. 4" face' /></Field>
                        <Field label="Max size"><input style={inputStyle} value={line.spec?.maxSize || ""} onChange={(e) => updateLineSpec(line, { maxSize: e.target.value })} placeholder='e.g. 8" face' /></Field>
                      </div>
                      <Field label="Paint tolerance"><input style={inputStyle} value={line.spec?.paintTolerance || ""} onChange={(e) => updateLineSpec(line, { paintTolerance: e.target.value })} placeholder="e.g. one side painted OK" /></Field>
                      <Field label="Knot / defect tolerance"><input style={inputStyle} value={line.spec?.knotTolerance || ""} onChange={(e) => updateLineSpec(line, { knotTolerance: e.target.value })} placeholder="e.g. no knots over 1 inch" /></Field>
                      <Field label="Other spec notes"><textarea style={{ ...inputStyle, minHeight: 50 }} value={line.spec?.notes || ""} onChange={(e) => updateLineSpec(line, { notes: e.target.value })} /></Field>
                      {customer?.spec && specSummary(customer.spec) && (
                        <button
                          onClick={() => updateLine(line.id, { spec: { ...customer.spec, photos: line.spec?.photos || [] } })}
                          className="mt-2 text-xs underline"
                          style={{ color: C.faint }}
                        >
                          Copy {customer.company}'s saved spec into this item
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Stored under spec.photos, where they've always been, so
                    GNWS Office and the change history keep reading them. */}
                <LinePhotos photos={line.spec?.photos || []} onChange={(photos) => updateLineSpec(line, { photos })} />

                <div className="mt-2 grid grid-cols-3 sm:grid-cols-4 gap-1.5">
                  {PROCESS_STEPS.map((s) => (
                    <label key={s.id} className="flex items-center gap-1.5 text-xs" style={{ color: C.faint }}>
                      <input
                        type="checkbox" checked={!!(line.steps && line.steps[s.id])}
                        onChange={(e) => updateLine(line.id, { steps: { ...(line.steps || defaultSteps()), [s.id]: e.target.checked } })}
                      />
                      {s.label}
                    </label>
                  ))}
                </div>
                {/* Which of those steps are finished. Runs tick these off
                    when they're done; tap one to fix it by hand. */}
                {PROCESS_STEPS.some((s) => line.steps?.[s.id]) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    <span style={{ fontFamily: MONO, fontSize: 10, color: C.faint, marginRight: 2 }}>DONE</span>
                    {PROCESS_STEPS.filter((s) => line.steps?.[s.id]).map((s) => {
                      const isDone = !!line.stepsDone?.[s.id];
                      return (
                        <button
                          key={s.id}
                          onClick={() => updateLine(line.id, { stepsDone: { ...(line.stepsDone || {}), [s.id]: !isDone } })}
                          className="rounded-sm px-1.5"
                          style={{ fontSize: 11, fontFamily: MONO, border: `1px solid ${isDone ? C.moss : C.kraftDark}`, background: isDone ? C.moss : "transparent", color: isDone ? "#fff" : C.faint }}
                        >
                          {isDone ? "✓ " : ""}{s.label}
                        </button>
                      );
                    })}
                    {line.steps?.rip && (
                      <label className="flex items-center gap-1 ml-2" style={{ fontFamily: MONO, fontSize: 10, color: C.faint }}>
                        RIP WIDTH
                        <input
                          style={{ ...inputStyle, width: 44, padding: "0 4px", fontSize: 12 }} inputMode="decimal"
                          value={line.runWidth || ""} placeholder={String(lineWidthIn({}, p) || "?")}
                          onChange={(e) => updateLine(line.id, { runWidth: e.target.value })}
                        />
                        IN
                      </label>
                    )}
                    {line.steps?.paint && (
                      <label className="flex items-center gap-1 ml-2" style={{ fontFamily: MONO, fontSize: 10, color: C.faint }}>
                        PAINT
                        <input
                          style={{ ...inputStyle, width: 80, padding: "0 4px", fontSize: 12 }}
                          value={line.paintColor || ""} placeholder={linePaintColor({ ...line, paintColor: "" }, p, wo) || "color"}
                          onChange={(e) => updateLine(line.id, { paintColor: e.target.value })}
                        />
                      </label>
                    )}
                    {line.steps?.paint && <LinePaintNeed line={line} wo={wo} products={products} workOrders={workOrders} />}
                    {openRunsFor(line.id).map((r) => (
                      <span key={r.id} className="rounded-sm px-1.5" style={{ fontSize: 11, fontFamily: MONO, background: C.gold, color: "#fff" }}>
                        in {r.number} ({stepLabel(r.step)})
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button onClick={() => removeLine(line.id)} className="shrink-0 opacity-40 hover:opacity-100 mt-1"><Trash2 size={16} /></button>
            </div>
          );
        })}
        <div className="p-3">
          <Btn onClick={addLine}><Plus size={14} /> Add line</Btn>
        </div>
      </div>

      <WorkPanel target={wo} kind="wo" session={session} goals={goals} sortLog={sortLog} runs={runs} workOrders={workOrders} onStartClick={() => setStartWorkOpen(true)} canStart={ACTIVE_WO_STATUSES.includes(wo.status)} />

      <ShippingPanel wo={wo} customer={customer} products={products} onChange={onChange} />
      {/* Pictures of the load on the truck or the pallets ready to go: proof
          of how it left, if a customer says something arrived damaged or
          short. */}
      <div className="rounded-sm px-3 pb-3 pt-1 mb-3" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <LinePhotos
          photos={wo.loadPhotos || []} onChange={(v) => update({ loadPhotos: v })} by={me || whoWorking || ""}
          title="Photos of the load" addLabel="Add a photo of the load"
          removeText="Remove this photo of the load?"
          hint="Before it ships or as it's loaded: the pallets, the straps, the truck. Proof of how it left."
        />
      </div>

      <div className="flex gap-2 mb-8 flex-wrap">
        <Btn kind="primary" onClick={() => setWoPrintOpen(true)}><Printer size={14} /> Print Work Order</Btn>
        <Btn kind="primary" onClick={() => setBolOpen(true)}><Printer size={14} /> Print Bill of Lading</Btn>
        <Btn kind="primary" onClick={() => setPalletModalOpen(true)}><Tag size={14} /> Print Pallet Labels</Btn>
        {isDropShip(wo) && <Btn kind="primary" onClick={() => setSlipOpen(true)}><FileText size={14} /> Print Packing Slip</Btn>}
        <Btn kind="primary" onClick={() => setDriverOpen(true)}><Truck size={14} /> Driver page{deliveryStatus(wo) ? ` · ${deliveryStatus(wo)}` : ""}</Btn>
        {onScheduleMe && <Btn onClick={() => onScheduleMe(wo.id)}><CalendarDays size={14} /> Put me on this job</Btn>}
        {!tracksUnits(wo, products) && unitTargets(wo, products).length > 0 && (
          <Btn onClick={() => update({ trackUnits: true })}><Truck size={14} /> Track units</Btn>
        )}
        <Btn onClick={onDelete}><Trash2 size={14} /> Delete work order</Btn>
      </div>
      <WorkOrderHistory wo={wo} history={history} sortLog={sortLog} team={team} onAddTeamMember={onAddTeamMember} onUpdateSort={onUpdateSort} onLog={onLog} />
      {woPrintOpen && <WorkOrderPrintView wo={wo} customer={customer} products={products} onClose={() => setWoPrintOpen(false)} />}
      {driverOpen && <DriverPageModal wo={wo} customer={customer} products={products} me={me} drivers={goals?.drivers || []} onDriversChange={onGoalsChange ? (list) => onGoalsChange((g) => ({ ...g, drivers: list })) : null} onChange={update} onClose={() => setDriverOpen(false)} />}
      {slipOpen && <PackingSlipPrintView wo={wo} customer={customer} products={products} onClose={() => setSlipOpen(false)} />}
      {bolOpen && <BOLModal wo={wo} customer={customer} products={products} onSave={(bol) => update({ bol: { ...(wo.bol || {}), ...bol } })} onClose={() => setBolOpen(false)} />}
      {palletModalOpen && (
        <PalletLabelModal
          wo={wo} customer={customer} products={products}
          onClose={() => setPalletModalOpen(false)}
          onGenerate={(labels) => { setPalletModalOpen(false); setPrintLabels(labels); }}
        />
      )}
      {printLabels && printLabels.length > 0 && (
        <FinishedLabelPrintView labels={printLabels} onClose={() => setPrintLabels(null)} onSavePdf={() => onLog?.(`Saved ${labelsText} as a PDF`)} />
      )}
      {startWorkOpen && (
        <StartWorkModal
          wo={wo} products={products} team={team} onAddTeamMember={onAddTeamMember}
          onClose={() => setStartWorkOpen(false)}
          onStart={(jobs) => { setStartWorkOpen(false); session.start(jobs); }}
        />
      )}
    </div>
  );
}

/* ---------------- Import Invoice/Quote (PDF -> draft Work Order) ----------------
   Sends the PDF to Claude and asks for structured JSON back. This is a
   best-effort first draft — the crew still reviews and fixes the created
   work order before relying on it. No dollar amounts are requested or
   stored anywhere in this flow. */

/* ---------------- Settings ----------------
   A starting point — whatever else belongs here can get added as it
   comes up. For now: the sorting throughput goal, the team roster
   (add/remove), and a way to reset your personal tab order. */

function SettingsModal({ team, onAddTeamMember, onRemoveTeamMember, goals, onGoalsChange, onResetTabOrder, betaFlow, onBetaFlow, onClose }) {
  const [newName, setNewName] = useState("");
  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Settings</div>
          <CloseBtn onClose={onClose} />
        </div>

        {/* Beta of the new order flow. Kept to this device, so trying it
            doesn't change anyone else's screens. */}
        <div className="mb-5 p-3 rounded-sm" style={{ background: C.paper, border: `1px dashed ${C.kraftDark}` }}>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={!!betaFlow} onChange={(e) => onBetaFlow(e.target.checked)} style={{ width: 18, height: 18, marginTop: 2 }} />
            <span>
              <span style={{ fontWeight: 700 }}>Beta: Fulfillment and Work Orders</span>
              <span className="block text-xs mt-0.5" style={{ color: C.faint }}>
                Orders become Fulfillment (getting sold orders from open to packed and shipped). Work Orders move to the Work tab as their own board, for making stock items, with or without a sales order. Only this device sees the change.
              </span>
            </span>
          </label>
        </div>

        <div className="mb-5">
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Sorting throughput goal</div>
          <div className="flex items-center gap-2">
            <input
              type="number" style={{ ...inputStyle, width: 100 }}
              value={goals?.boardsPerHour ?? ""} placeholder="—"
              onChange={(e) => onGoalsChange({ ...goals, boardsPerHour: e.target.value })}
            />
            <span className="text-sm" style={{ color: C.faint }}>boards / man-hour</span>
          </div>
        </div>

        <div className="mb-5">
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Team roster</div>
          <div className="space-y-1 mb-2">
            {team.map((name) => (
              <div key={name} className="flex items-center justify-between px-3 py-1.5 rounded-sm text-sm" style={{ background: C.paper }}>
                <span>{name}</span>
                <button
                  title="Move to former crew. Their logged work and hours stay in the app."
                  onClick={() => { onRemoveTeamMember(name); onGoalsChange({ ...goals, formerCrew: [...new Set([...(goals?.formerCrew || []), name])] }); }}
                  className="opacity-40 hover:opacity-100 text-xs flex items-center gap-1" style={{ fontFamily: MONO }}
                >
                  <Archive size={13} /> archive
                </button>
              </div>
            ))}
          </div>
          {(goals?.formerCrew || []).length > 0 && (
            <div className="mb-2">
              <div className="text-xs mb-1" style={{ color: C.faint, fontFamily: MONO }}>FORMER CREW · their work history stays in reports and the work log</div>
              <div className="flex flex-wrap gap-1.5">
                {goals.formerCrew.map((name) => (
                  <span key={name} className="px-2 py-1 rounded-sm text-xs flex items-center gap-1.5" style={{ border: `1px solid ${C.kraftDark}`, color: C.faint }}>
                    {name}
                    <button
                      title="Bring back to the team" className="underline"
                      onClick={() => { onAddTeamMember(name); onGoalsChange({ ...goals, formerCrew: goals.formerCrew.filter((n) => n !== name) }); }}
                    >restore</button>
                  </span>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              style={{ ...inputStyle, flex: 1 }} value={newName} onChange={(e) => setNewName(e.target.value)}
              placeholder="Add name" onKeyDown={(e) => { if (e.key === "Enter" && newName.trim()) { onAddTeamMember(newName.trim()); setNewName(""); } }}
            />
            <Btn onClick={() => { if (newName.trim()) { onAddTeamMember(newName.trim()); setNewName(""); } }}><Plus size={14} /> Add</Btn>
          </div>
        </div>

        <div className="mb-5">
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 2 }}>Estimating rates</div>
          <p className="text-xs mb-2" style={{ color: C.faint }}>
            Square feet one person gets through per hour at each step. Work order labor estimates use these. Blank uses the baseline measured on the InStone run.
          </p>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
            {PROCESS_STEPS.map((s) => (
              <label key={s.id} className="flex items-center justify-between gap-2 text-sm">
                <span>{s.label}</span>
                <input
                  type="number" style={{ ...inputStyle, width: 80, padding: "3px 6px" }}
                  value={goals?.stepRates?.[s.id] ?? ""}
                  placeholder={BASELINE_SF_PER_MANHOUR[s.id] ? String(BASELINE_SF_PER_MANHOUR[s.id]) : "none"}
                  onChange={(e) => onGoalsChange({ ...goals, stepRates: { ...(goals?.stepRates || {}), [s.id]: e.target.value } })}
                />
              </label>
            ))}
          </div>
        </div>

        <div>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Tab order</div>
          <p className="text-xs mb-2" style={{ color: C.faint }}>Your tab arrangement is personal to this browser. Reset it back to default here.</p>
          <Btn onClick={onResetTabOrder}><RefreshCw size={13} /> Reset to default order</Btn>
        </div>

        {/* Which copy of the app this device is actually running. A phone can
            sit on an old one for days, which makes "is that fixed yet"
            impossible to answer by looking. */}
        <div className="mt-5 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
            App version: {typeof __BUILD_STAMP__ === "string" ? __BUILD_STAMP__ : "dev"} UTC
          </div>
          <div className="text-xs mt-1" style={{ color: C.faint }}>
            If this is older than a change you're waiting on, this device is still on an old copy.
            Close the app completely and open it again.
          </div>
        </div>
      </div>
    </div>
  );
}

function ImportInvoiceModal({ customers, products, onClose, onImported }) {
  const [mode, setMode] = useState("paste");
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Same extraction either way — a PDF and pasted text just become
  // different content blocks for the server to hand Claude (see
  // api/parse-invoice.js). fileName is only ever set for the PDF path;
  // it's just what goes in the new work order's notes.
  const parseAndImport = async (body, fileName) => {
    setBusy(true);
    setError("");
    try {
      // The SKU list goes along with the order text so lines come back
      // pointing at real items instead of loose descriptions the crew has
      // to match by hand. Test SKUs and the placeholder aren't offered.
      const catalog = (products || [])
        .filter((p) => p.sku && !/^ZZ/i.test(p.sku) && p.sku !== "NEW-SKU")
        .map((p) => ({ sku: p.sku, name: p.name }));
      const response = await fetch("/api/parse-invoice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...body, catalog,
          customers: (customers || []).filter((c) => c.company).map((c) => ({ company: c.company, contact: c.contact || "", email: c.email || "" })),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Server couldn't read that");
      const textBlock = (data.content || []).find((b) => b.type === "text");
      if (!textBlock) throw new Error("No readable response came back");
      const cleaned = textBlock.text.replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(cleaned);

      // The reader picks the buyer off our own list, so an exact name wins.
      // The loose match is only for when it couldn't.
      const nameKey = (parsed.customerName || "").toLowerCase().trim();
      const match = nameKey
        ? customers.find((c) => (c.company || "").toLowerCase().trim() === nameKey)
          || customers.find((c) => c.company && (c.company.toLowerCase().includes(nameKey) || nameKey.includes(c.company.toLowerCase())))
        : null;

      onImported({ parsed, matchedCustomerId: match?.id || "", fileName });
    } catch (e) {
      setError(`Couldn't read that automatically, so nothing was created — you can still start a work order manually. (${e.message || "unknown error"})`);
    } finally {
      setBusy(false);
    }
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    try {
      const base64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(",")[1]);
        r.onerror = () => reject(new Error("Could not read that file"));
        r.readAsDataURL(file);
      });
      await parseAndImport({ base64 }, file.name);
    } catch (e) {
      setError(`Couldn't read that file. (${e.message || "unknown error"})`);
    }
  };
  const handlePaste = () => {
    if (!pasted.trim()) return;
    parseAndImport({ text: pasted.trim() }, null);
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Enter an order</div>
          <CloseBtn onClose={onClose} />
        </div>
        <p className="text-sm mb-3" style={{ color: C.faint }}>
          Paste the order — an email, a text, whatever the customer sent — or upload the PDF. It reads the customer, their order number, the items, prices and payment, and makes the sales order and the work order together; look them over before the crew works from it.
        </p>

        <div className="flex gap-2 mb-3">
          {[["paste", "Paste text"], ["pdf", "Upload PDF"]].map(([id, label]) => (
            <button
              key={id} onClick={() => { setMode(id); setError(""); }} disabled={busy}
              className="px-3 py-1.5 rounded-sm text-xs"
              style={{ fontFamily: MONO, background: mode === id ? C.ink : "transparent", color: mode === id ? "#fff" : C.faint, border: `1px solid ${mode === id ? C.ink : C.kraftDark}` }}
            >
              {label}
            </button>
          ))}
        </div>

        {mode === "paste" ? (
          <>
            <textarea
              autoFocus
              style={{ ...inputStyle, minHeight: 160 }}
              placeholder="Paste the order here…"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              disabled={busy}
            />
            <div className="mt-3">
              <Btn kind="primary" onClick={handlePaste} disabled={busy || !pasted.trim()} big>
                <Check size={16} /> Create order
              </Btn>
            </div>
          </>
        ) : (
          <input
            type="file" accept="application/pdf" disabled={busy}
            onChange={(e) => handleFileUpload(e.target.files?.[0])}
            style={{ fontSize: 13 }}
          />
        )}

        {busy && <div className="text-sm mt-3" style={{ color: C.faint }}>Reading it…</div>}
        {error && <div className="text-sm mt-3" style={{ color: C.warn }}>{error}</div>}
      </div>
    </div>
  );
}

/* A customer's private page: their orders, where each stands, the units
   truck, ship dates, the driver's ETA and delivery photos, tracking. No
   prices or notes. See src/customerPortal.js. */
function CustomerPortalPanel({ c, workOrders, products, me, onUpdate }) {
  const [preview, setPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const link = c.portalLink?.active ? c.portalLink : null;
  if (!canHavePortal(c)) return null;
  const url = link ? portalUrl(window.location.origin, link.token) : "";
  const copy = async () => { try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { prompt("Copy this link:", url); } };
  const send = (how) => {
    const msg = `Here's your page for following your orders with Good News Wood Salvation, from the shop floor to delivery: ${url}`;
    const a = document.createElement("a");
    a.href = how === "email"
      ? `mailto:${c.email || ""}?subject=${encodeURIComponent("Your orders with Good News Wood Salvation")}&body=${encodeURIComponent(msg)}`
      : `sms:${String(c.phone || "").replace(/[^\d+]/g, "")}?&body=${encodeURIComponent(msg)}`;
    a.click();
  };
  const make = () => onUpdate({ portalLink: { token: newPortalToken(), active: true, createdAt: new Date().toISOString(), by: me || "" } });
  const turnOff = () => { if (confirm(`Turn off ${c.company}'s page? Their link stops working.`)) onUpdate({ portalLink: { ...c.portalLink, active: false } }); };
  const view = preview ? customerView(c, workOrders, products, {}) : null;
  return (
    <div className="mt-3 pt-3 space-y-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
      <div className="flex items-center gap-1.5" style={{ fontWeight: 700, color: C.moss }}><ExternalLink size={14} /> Customer page</div>
      <div className="text-xs" style={{ color: C.faint }}>A private link where they can follow their orders: where each is in the shop, units built, ship dates, the driver's ETA and delivery photos. No prices or notes.</div>
      {link ? (
        <>
          <div className="flex gap-2 items-center">
            <input readOnly style={{ ...inputStyle, fontFamily: MONO, fontSize: 12 }} value={url} onFocus={(e) => e.target.select()} />
            <Btn onClick={copy}><Copy size={14} /> {copied ? "Copied" : "Copy"}</Btn>
          </div>
          <div className="flex gap-2 flex-wrap">
            {c.email && <Btn kind="primary" onClick={() => send("email")}><Mail size={14} /> Email it</Btn>}
            {c.phone && <Btn kind="primary" onClick={() => send("text")}><Mail size={14} /> Text it</Btn>}
            <Btn onClick={() => setPreview(!preview)}>{preview ? "Hide preview" : "Preview their page"}</Btn>
            <Btn onClick={turnOff}><X size={14} /> Turn off</Btn>
          </div>
        </>
      ) : (
        <div className="flex gap-2 flex-wrap">
          <Btn kind="primary" onClick={make}><ExternalLink size={14} /> Make their page</Btn>
          <Btn onClick={() => setPreview(!preview)}>{preview ? "Hide preview" : "Preview their page"}</Btn>
        </div>
      )}
      {view && (
        <div style={{ border: `1px solid ${C.kraftDark}`, borderRadius: 6, overflow: "hidden" }}>
          <CustomerView view={view} preview />
        </div>
      )}
    </div>
  );
}

function CustomersTab({ customers, onChange, workOrders = [], products = [], me }) {
  const [openId, setOpenId] = useState(null);
  useBackLayer(!!openId, () => setOpenId(null));
  const [pinnedId, setPinnedId] = useState(null);
  const [sortBy, setSortBy] = useState("name");
  const update = (id, patch) => onChange(customers.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  const updateSpec = (id, patch) => onChange(customers.map((c) => (c.id === id ? { ...c, spec: { ...c.spec, ...patch } } : c)));
  const remove = (id) => onChange(customers.filter((c) => c.id !== id));
  const add = () => {
    const c = { id: uid(), company: "New customer", contact: "", address: "", city: "", state: "", zip: "", country: "USA", phone: "", email: "", flags: "", favorite: false, spec: { minSize: "", maxSize: "", paintTolerance: "", knotTolerance: "", notes: "" } };
    onChange([c, ...customers]);
    setOpenId(c.id);
    setPinnedId(c.id);
  };

  const shown = customers.slice().sort((a, b) => {
    // A just-created record floats to the top regardless of sort, so you
    // never have to hunt for "New customer" alphabetically mid-list.
    if (a.id === pinnedId) return -1;
    if (b.id === pinnedId) return 1;
    const favDiff = Number(!!b.favorite) - Number(!!a.favorite);
    if (favDiff !== 0) return favDiff;
    const av = (sortBy === "city" ? a.city : a.company) || "";
    const bv = (sortBy === "city" ? b.city : b.company) || "";
    return av.localeCompare(bv);
  });

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <Btn kind="primary" onClick={add}><Plus size={14} /> Add customer</Btn>
        <span className="text-xs" style={{ color: C.faint, fontFamily: MONO, marginLeft: 8 }}>SORT BY</span>
        {[["name", "Name"], ["city", "City"]].map(([id, label]) => (
          <button
            key={id} onClick={() => setSortBy(id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: sortBy === id ? C.ink : "transparent", color: sortBy === id ? "#fff" : C.faint, border: `1px solid ${sortBy === id ? C.ink : C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        {shown.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm" style={{ color: C.faint }}>No customers to show.</div>
        ) : (
          shown.map((c) => {
            const open = openId === c.id;
            const missingAddr = !c.address && !c.city;
            return (
              <div key={c.id} style={{ borderBottom: `1px solid ${C.kraft}` }}>
                <div className="px-4 py-2.5 flex items-center gap-3">
                  <button onClick={() => update(c.id, { favorite: !c.favorite })} title={c.favorite ? "Unfavorite" : "Favorite"} className="shrink-0" style={{ color: c.favorite ? C.gold : C.kraftDark }}>
                    <Star size={16} fill={c.favorite ? C.gold : "none"} />
                  </button>
                  <button onClick={() => setOpenId(open ? null : c.id)} className="text-left flex-1 min-w-0">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span style={{ fontWeight: 700, fontSize: 14 }}>{c.company}</span>
                      {c.city && <span className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>{c.city}</span>}
                    </div>
                    {missingAddr ? (
                      <div className="text-xs mt-0.5" style={{ color: C.warn, fontFamily: MONO }}><AlertTriangle size={11} className="inline mr-1" />No address on file</div>
                    ) : (
                      <div className="text-xs mt-0.5" style={{ color: C.faint }}>{[c.contact, c.phone].filter(Boolean).join(" · ")}</div>
                    )}
                  </button>
                  <button onClick={() => remove(c.id)} className="opacity-40 hover:opacity-100 shrink-0"><Trash2 size={14} /></button>
                </div>

                {open && (
                  <div className="px-4 pb-4 space-y-2" style={{ background: C.paper }}>
                    <Field label="Company"><input style={inputStyle} value={c.company} onChange={(e) => update(c.id, { company: e.target.value })} /></Field>
                    <Field label="Contact"><input style={inputStyle} value={c.contact} onChange={(e) => update(c.id, { contact: e.target.value })} /></Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Phone"><input style={{ ...inputStyle, fontFamily: MONO }} value={c.phone || ""} onChange={(e) => update(c.id, { phone: e.target.value })} /></Field>
                      <Field label="Email"><input style={{ ...inputStyle, fontFamily: MONO, fontSize: 13 }} value={c.email || ""} onChange={(e) => update(c.id, { email: e.target.value })} /></Field>
                    </div>
                    <Field label="Street address"><input style={inputStyle} value={c.address || ""} onChange={(e) => update(c.id, { address: e.target.value })} /></Field>
                    <div className="grid grid-cols-3 gap-2">
                      <Field label="City"><input style={inputStyle} value={c.city || ""} onChange={(e) => update(c.id, { city: e.target.value })} /></Field>
                      <Field label="State/Prov"><input style={inputStyle} value={c.state || ""} onChange={(e) => update(c.id, { state: e.target.value })} /></Field>
                      <Field label="Zip/Postal"><input style={inputStyle} value={c.zip || ""} onChange={(e) => update(c.id, { zip: e.target.value })} /></Field>
                    </div>
                    <Field label="Country"><input style={inputStyle} value={c.country || ""} onChange={(e) => update(c.id, { country: e.target.value })} /></Field>

                    {/* Distributors like Huasna: their orders go to their customer. */}
                    <div className="mt-3 pt-3 space-y-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <div className="flex items-center gap-1.5" style={{ fontWeight: 700, color: C.redwood }}><Truck size={14} /> Where their orders ship</div>
                      <label className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1" checked={!!c.shipsToEndCustomer} onChange={(e) => update(c.id, { shipsToEndCustomer: e.target.checked })} />
                        <span>Orders go to their customer, never to this address. An order can't ship without the end customer's address.</span>
                      </label>
                      <label className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1" checked={!!c.labelsFromCustomer} onChange={(e) => update(c.id, { labelsFromCustomer: e.target.checked })} />
                        <span>They send us the shipping labels. We send box sizes and weights; an order can't ship until their tracking numbers are on it.</span>
                      </label>
                    </div>

                    <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <div className="flex items-center gap-1.5 mb-2" style={{ fontWeight: 700, color: C.gold }}>
                        <ClipboardList size={14} /> Sorting / Milling Spec
                      </div>
                      <div className="text-xs mb-2" style={{ color: C.faint }}>
                        Refine this as you go — it's a reference card the crew checks while sorting, not a hard rule the app enforces.
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <Field label="Min size"><input style={inputStyle} value={c.spec?.minSize || ""} onChange={(e) => updateSpec(c.id, { minSize: e.target.value })} placeholder='e.g. 4" face' /></Field>
                        <Field label="Max size"><input style={inputStyle} value={c.spec?.maxSize || ""} onChange={(e) => updateSpec(c.id, { maxSize: e.target.value })} placeholder='e.g. 8" face' /></Field>
                      </div>
                      <Field label="Paint tolerance"><input style={inputStyle} value={c.spec?.paintTolerance || ""} onChange={(e) => updateSpec(c.id, { paintTolerance: e.target.value })} placeholder="e.g. one side painted OK" /></Field>
                      <Field label="Knot / defect tolerance"><input style={inputStyle} value={c.spec?.knotTolerance || ""} onChange={(e) => updateSpec(c.id, { knotTolerance: e.target.value })} placeholder="e.g. no knots over 1 inch" /></Field>
                      <Field label="Other notes"><textarea style={{ ...inputStyle, minHeight: 60 }} value={c.spec?.notes || ""} onChange={(e) => updateSpec(c.id, { notes: e.target.value })} /></Field>
                    </div>

                    <CustomerPortalPanel c={c} workOrders={workOrders} products={products} me={me} onUpdate={(patch) => update(c.id, patch)} />
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/* Which units a SKU can meaningfully be counted in, and the two it shows
   by default. Categories differ in how the floor actually counts them:
   rough wood moves in boards and pallets, milled stock in planks and
   boxes, paint in gallons, packaging in whatever the roll/box is called.

   Only units with a real conversion are offered — otherwise picking
   "planks" on a SKU with no plank conversion would read 1:1 and imply a
   relationship that was never configured. */
const CATEGORY_UNITS = {
  // Raw and sorted stock lives on pallets and gets counted that way — a
  // rack is "six pallets and change", not "2,400 boards". Boards stay as
  // the second figure, since that's what the logs move in. SKUs with no
  // boards-per-pallet set (the 11xx family) have no pallet conversion to
  // fall back on, so they show boards alone.
  wood: ["pallet", "board"],
  milled: ["plank", "box"],
  paint: ["gal", "qt"],
  packing: [],
};

function unitOptionsFor(product) {
  const canonical = canonicalUnitFor(product);
  const graph = buildUnitGraph(product);
  return [canonical, ...Object.keys(graph).filter((u) => u !== canonical)];
}

function defaultUnitsFor(product) {
  const opts = unitOptionsFor(product);
  const wanted = (CATEGORY_UNITS[product.category || "wood"] || []).filter((u) => opts.includes(u));
  const rest = opts.filter((u) => !wanted.includes(u));
  return [...wanted, ...rest].slice(0, 2);
}

/* Two editable quantity boxes on one row, each with its own unit picker.
   Type into either and the stored on-hand updates; the other box follows.
   The chosen units are saved on the product, so a SKU keeps whichever
   pair makes sense for it. */
function TwoUnitCell({ product, value, onChange, onUnitsChange }) {
  const [editing, setEditing] = useState(null);
  const canonical = canonicalUnitFor(product);
  const opts = unitOptionsFor(product);
  const saved = (product.displayUnits || []).filter((u) => opts.includes(u));
  const [u1, u2] = saved.length ? [saved[0], saved[1]] : defaultUnitsFor(product);

  const show = (u) => {
    if (!u) return "";
    if (editing && editing.unit === u) return editing.raw;
    const q = convertQty(product, value, canonical, u);
    if (!Number.isFinite(q)) return "";
    const dp = u === "board" || u === "plank" ? 0 : 2;
    return String(Math.round(q * 10 ** dp) / 10 ** dp);
  };

  const box = (u, slot) => {
    if (!u) return null;
    return (
      <span key={slot} className="flex items-center gap-1">
        <input
          type="number"
          style={{ ...inputStyle, width: 66, padding: "3px 5px", fontSize: 13, textAlign: "right", fontFamily: MONO, fontWeight: 700 }}
          value={show(u)}
          onClick={(e) => e.stopPropagation()}
          onFocus={() => setEditing({ unit: u, raw: show(u) })}
          onBlur={() => setEditing(null)}
          onChange={(e) => {
            setEditing({ unit: u, raw: e.target.value });
            const asCanonical = convertQty(product, e.target.value, u, canonical);
            onChange(Number.isFinite(asCanonical) ? asCanonical : 0);
          }}
        />
        <select
          style={{ ...inputStyle, width: 72, padding: "3px 2px", fontSize: 11 }}
          value={u}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            const next = slot === 0 ? [e.target.value, u2] : [u1, e.target.value];
            onUnitsChange(next.filter(Boolean));
          }}
        >
          {opts.map((o) => <option key={o} value={o}>{unitLabel(o)}</option>)}
        </select>
      </span>
    );
  };

  // Deliberately no wrapping: letting these stack doubles every row height
  // and turns a 45-SKU list into a scroll marathon.
  return (
    <span className="flex items-center gap-1.5" style={{ whiteSpace: "nowrap" }}>
      {[box(u1, 0), box(u2, 1)]}
      <StepButtons product={product} value={value} onChange={onChange} />
    </span>
  );
}

// One tap adds or takes away a whole unit, the way stock actually moves
// (Ero, Dec 9): a pallet when the item comes by the unit, else a box, else
// one of whatever it's counted in.
function stepUnitFor(product) {
  const opts = unitOptionsFor(product);
  if (product?.category === "paint" && opts.includes("bucket")) return "bucket";
  if (opts.includes("pallet")) return "pallet";
  if (opts.includes("box")) return "box";
  return canonicalUnitFor(product);
}
function StepButtons({ product, value, onChange }) {
  const canonical = canonicalUnitFor(product);
  const unit = stepUnitFor(product);
  const step = convertQty(product, 1, unit, canonical);
  if (!Number.isFinite(step) || step <= 0) return null;
  const what = unit === canonical ? `1 ${unitLabel(unit).replace(/s$/, "")}` : `1 ${unitLabel(unit).replace(/s$/, "")} (${fmtConv(step)} ${unitLabel(canonical)})`;
  const bump = (dir) => (e) => {
    e.stopPropagation();
    const next = Math.max(0, Math.round(((Number(value) || 0) + dir * step) * 1000) / 1000);
    onChange(next);
  };
  const btn = { width: 26, height: 26, fontWeight: 900, fontSize: 15, lineHeight: 1, border: `1px solid ${C.kraftDark}`, background: C.paper, color: C.ink };
  return (
    <span className="flex items-center gap-0.5 ml-1">
      <button className="rounded-sm" style={btn} title={`Take away ${what}`} aria-label={`Take away ${what}`} onClick={bump(-1)}>−</button>
      <button className="rounded-sm" style={btn} title={`Add ${what}`} aria-label={`Add ${what}`} onClick={bump(1)}>+</button>
    </span>
  );
}

/* Condition buckets.

   `onHand` keeps meaning what it always did — good, usable stock — so
   every picker, conversion and report that reads it stays correct. Waste
   and rework sit alongside it rather than inside it, because a pallet of
   boards with nails in it is real material you own but can't sell today,
   and folding it into on-hand would quietly overstate what's sellable.

   Rework carries a note (to be trimmed, too thin, nails and screws) since
   what has to happen to it is the whole point of tracking it separately. */
const CONDITIONS = [
  { key: "onHand", label: "Good", color: "moss", note: false },
  { key: "reworkQty", label: "Rework", color: "gold", note: "reworkNote" },
  { key: "wasteQty", label: "Waste", color: "redwood", note: "wasteNote" },
];
const conditionTotal = (p) =>
  (Number(p.onHand) || 0) + (Number(p.reworkQty) || 0) + (Number(p.wasteQty) || 0);

/* ---------------- Inventory ----------------
   Same list-and-detail shape as GNWS Office: a sortable, searchable table
   with archive, and a full-page editor behind each row. The old accordion
   made you scroll a 45-row list to find anything and expanded editors
   inline, which pushed everything else off screen. */

function InventoryDetail({ product, products, invLog, onChange, onBack, onDelete, onDuplicate }) {
  const p = product;
  const category = p.category || "wood";
  const canonicalUnit = canonicalUnitFor(p);
  const [reorderUnit, setReorderUnit] = useState(canonicalUnit);
  const update = (patch) => onChange({ ...p, ...patch });

  const updateConversion = (key, patch) =>
    update({ conversions: (p.conversions || []).map((c) => (c.key === key ? { ...c, ...patch } : c)) });
  const addConversion = () =>
    update({ conversions: [...(p.conversions || []), { key: uid(), qtyA: "", unitA: "board", qtyB: "", unitB: "" }] });
  const removeConversion = (key) =>
    update({ conversions: (p.conversions || []).filter((c) => c.key !== key) });
  const updateDims = (patch) => {
    const merged = { ...p, ...patch };
    const w = Number(merged.widthIn) || 0;
    const l = Number(merged.lengthIn) || 0;
    const extra = w > 0 && l > 0 ? { sfPerBoard: Math.round(((w * l) / 144) * 1000) / 1000 } : {};
    update({ ...patch, ...extra });
  };

  return (
    <div className="max-w-3xl mx-auto">
      <div className="flex items-center justify-between mb-4">
        <Btn onClick={onBack}><ChevronLeft size={14} /> All inventory</Btn>
        <div className="flex items-center gap-2">
          <button
            onClick={() => update({ favorite: !p.favorite })}
            title={p.favorite ? "Unfavorite" : "Favorite — keeps it at the top of every picker"}
            style={{ color: p.favorite ? C.gold : C.kraftDark }}
          >
            <Star size={18} fill={p.favorite ? C.gold : "none"} />
          </button>
          {p.archived && <Badge color={C.faint}>Archived</Badge>}
        </div>
      </div>

      <div className="rounded-sm p-5 mb-4" style={{ background: C.ink, color: "#fff" }}>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="SKU">
            <input
              style={{ ...inputStyle, background: "#2a241d", color: "#fff", borderColor: "#4a423a", fontFamily: MONO, fontWeight: 800 }}
              value={p.sku} onChange={(e) => update({ sku: e.target.value })}
            />
          </Field>
          <Field label="Name">
            <input
              style={{ ...inputStyle, background: "#2a241d", color: "#fff", borderColor: "#4a423a" }}
              value={p.name} onChange={(e) => update({ name: e.target.value })}
            />
          </Field>
        </div>
        {/* What this item looks like, so the crew can match a finish or a
            box by eye (Ero, Dec 16). Same photo box and storage as the
            reference photos on work order lines. */}
        <LinePhotos
          photos={p.photos || []} onChange={(photos) => update({ photos })}
          addLabel="Add reference photo" removeText="Remove this reference photo from the item?"
        />
      </div>

      <div className="rounded-sm p-4 mb-4 space-y-2" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <Field label="Category">
          <select style={inputStyle} value={category} onChange={(e) => update({ category: e.target.value })}>
            <option value="wood">Wood (boards, pallets)</option>
            <option value="milled">Milled wood (planks, boxes)</option>
            <option value="paint">Paint</option>
            <option value="packing">Packaging</option>
            <option value="supplies">Shop supplies</option>
            <option value="gear">Safety gear</option>
            <option value="blades">Saw blades</option>
            <option value="onetime">One-time purchase</option>
            <option value="service">Service (not stocked)</option>
          </select>
        </Field>

        {category === "service" ? (
          <Field label="Sold per">
            <input style={{ ...inputStyle, width: 120 }} value={p.unitLabel || ""} placeholder="ea" onChange={(e) => update({ unitLabel: e.target.value })} />
            <div className="text-xs mt-1" style={{ color: C.faint }}>
              Sold, not stocked: no on-hand count, and it stays off count sheets and the floor pickers.
              "ea" for a flat charge, or "sf" to price it by the square foot.
            </div>
          </Field>
        ) : isShelfStock({ category }) ? (
          <>
            <Field label="On hand">
              <div className="flex items-center gap-1">
                <input type="number" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={p.onHand ?? ""} onChange={(e) => update({ onHand: e.target.value })} />
                <input style={{ ...inputStyle, width: 70, fontSize: 12 }} value={p.unitLabel || ""} placeholder="ea" onChange={(e) => update({ unitLabel: e.target.value })} />
              </div>
            </Field>
            {/* A box's outside size is what the carrier charges on, so the
                Shipping panel fills it in from here for any product that
                packs into this box. Empty weight gets added to the wood. */}
            {category === "packing" && <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: C.gold }}>Box size for shipping (outside, inches)</div>
              <div className="grid grid-cols-4 gap-2">
                <Field label="Length"><input type="number" style={inputStyle} value={p.boxL ?? ""} placeholder="—" onChange={(e) => update({ boxL: e.target.value })} /></Field>
                <Field label="Width"><input type="number" style={inputStyle} value={p.boxW ?? ""} placeholder="—" onChange={(e) => update({ boxW: e.target.value })} /></Field>
                <Field label="Height"><input type="number" style={inputStyle} value={p.boxH ?? ""} placeholder="—" onChange={(e) => update({ boxH: e.target.value })} /></Field>
                <Field label="Empty lbs"><input type="number" style={inputStyle} value={p.boxLbs ?? ""} placeholder={String(EMPTY_BOX_LBS)} onChange={(e) => update({ boxLbs: e.target.value })} /></Field>
              </div>
            </div>}
          </>
        ) : (
          <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
            <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 2, color: C.gold }}>On hand by condition</div>
            <div className="text-xs mb-2" style={{ color: C.faint }}>
              Type into whichever unit you counted in — the others follow. Only <strong>Good</strong> counts as
              sellable stock; rework and waste are tracked separately so they don't inflate what's available.
            </div>
            {CONDITIONS.map((c) => (
              <div key={c.key} className="mb-2 pb-2" style={{ borderBottom: `1px solid ${C.kraft}` }}>
                <div className="flex items-center gap-1.5 mb-1" style={{ fontFamily: MONO, fontSize: 11, color: C[c.color] }}>
                  <span style={{ width: 8, height: 8, borderRadius: 99, background: C[c.color], display: "inline-block" }} />
                  {c.label.toUpperCase()}
                </div>
                <MultiUnitQty product={p} value={p[c.key]} onChange={(v) => update({ [c.key]: v })} />
                {c.note && (
                  <input
                    className="mt-1" style={{ ...inputStyle, fontSize: 13 }}
                    placeholder={c.key === "reworkQty" ? "What has to happen to it — trim, de-nail, re-sort…" : "Why it's waste"}
                    value={p[c.note] || ""} onChange={(e) => update({ [c.note]: e.target.value })}
                  />
                )}
              </div>
            ))}
            <div style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
              Total on site: {num(conditionTotal(p))} {unitLabel(canonicalUnit)}
            </div>
          </div>
        )}

        {(category === "wood" || category === "milled") && (
          <>
            <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: C.gold }}>Dimensions</div>
              <div className="grid grid-cols-3 gap-2">
                <Field label="Thickness (in)"><input type="number" style={inputStyle} value={p.thickness ?? ""} placeholder="—" onChange={(e) => update({ thickness: e.target.value })} /></Field>
                <Field label="Width (in)"><input type="number" style={inputStyle} value={p.widthIn ?? ""} placeholder="—" onChange={(e) => updateDims({ widthIn: e.target.value })} /></Field>
                <Field label="Length (in)"><input type="number" style={inputStyle} value={p.lengthIn ?? ""} placeholder="—" onChange={(e) => updateDims({ lengthIn: e.target.value })} /></Field>
              </div>
            </div>

            <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <div className="grid grid-cols-2 gap-2">
                <Field label="SF per board"><input type="number" style={inputStyle} value={p.sfPerBoard ?? ""} placeholder="—" onChange={(e) => update({ sfPerBoard: e.target.value })} /></Field>
                <Field label="Boards per pallet"><input type="number" style={inputStyle} value={p.boardsPerUnit ?? ""} placeholder="—" onChange={(e) => update({ boardsPerUnit: e.target.value })} /></Field>
                {/* Milled stock is counted in planks and boxes, so those two
                    conversions get their own fields rather than having to be
                    hand-built in the conversions list below. */}
                <Field label="Planks per board"><input type="number" style={inputStyle} value={p.planksPerBoard ?? ""} placeholder="—" onChange={(e) => update({ planksPerBoard: e.target.value })} /></Field>
                <Field label="Boards per box"><input type="number" style={inputStyle} value={p.boardsPerBox ?? ""} placeholder="—" onChange={(e) => update({ boardsPerBox: e.target.value })} /></Field>
                <Field label="Orders count it in">
                  <select style={inputStyle} value={p.countBy === "pieces" ? "pieces" : "sf"} onChange={(e) => update({ countBy: e.target.value === "pieces" ? "pieces" : "" })}>
                    <option value="sf">Square feet</option>
                    <option value="pieces">Pieces and linear feet (trim)</option>
                  </select>
                </Field>
              </div>
              {/* Which box this SKU actually packs into. Knowing a box holds
                  16 boards doesn't say which box off the shelf to grab, and
                  that was being worked out fresh on every order. */}
              <div className="mt-2">
                <Field label="Default box">
                  <select style={inputStyle} value={p.boxProductId || ""} onChange={(e) => update({ boxProductId: e.target.value })}>
                    <option value="">— No box set —</option>
                    {products.filter((x) => x.category === "packing" && !x.archived).map((x) => (
                      <option key={x.id} value={x.id}>{x.sku} — {x.name}{boxDims(x) ? "" : " (no size set)"}</option>
                    ))}
                  </select>
                </Field>
                <div className="text-xs mt-1" style={{ color: C.faint }}>
                  The Shipping panel starts with this box, and with as many as the order needs at {p.boardsPerBox || "the boards-per-box count"} per box.
                </div>
              </div>
            </div>

            <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: C.gold }}>Packing &amp; Conversions</div>
              <div className="text-xs mb-2" style={{ color: C.faint }}>"[Qty] [Unit] per [Qty] [Unit]" — e.g. 40 boards per 1 Box. Pick from units this SKU already has, or type a brand new one.</div>
              <datalist id={`units-${p.id}`}>
                {unitsFor(p).map((u) => <option key={u} value={u} />)}
              </datalist>
              <div className="space-y-2">
                {(p.conversions || []).map((c) => (
                  <div key={c.key} className="flex items-end gap-2 flex-wrap">
                    <Field label="Qty" w={70}><input type="number" style={inputStyle} value={c.qtyA ?? ""} onChange={(e) => updateConversion(c.key, { qtyA: e.target.value })} /></Field>
                    <Field label="Unit" w={110}><input list={`units-${p.id}`} style={inputStyle} value={c.unitA ?? ""} placeholder="board" onChange={(e) => updateConversion(c.key, { unitA: e.target.value })} /></Field>
                    <span className="text-xs pb-2" style={{ color: C.faint, fontFamily: MONO }}>PER</span>
                    <Field label="Qty" w={70}><input type="number" style={inputStyle} value={c.qtyB ?? ""} onChange={(e) => updateConversion(c.key, { qtyB: e.target.value })} /></Field>
                    <Field label="Unit" w={110}><input list={`units-${p.id}`} style={inputStyle} value={c.unitB ?? ""} placeholder="e.g. Box, Skid" onChange={(e) => updateConversion(c.key, { unitB: e.target.value })} /></Field>
                    <button onClick={() => removeConversion(c.key)} className="opacity-40 hover:opacity-100 mb-2"><Trash2 size={16} /></button>
                  </div>
                ))}
              </div>
              <Btn onClick={addConversion}><Plus size={14} /> Add Conversion</Btn>
            </div>

            <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <Field label="Painted with">
                <select
                  style={{ ...inputStyle, marginTop: 8 }}
                  value={p.paintProductId || ""}
                  onChange={(e) => update({ paintProductId: e.target.value })}
                >
                  <option value="">— Not painted (natural / brushed) —</option>
                  {products.filter((x) => x.category === "paint").map((x) => (
                    <option key={x.id} value={x.id}>{x.sku} — {x.name}</option>
                  ))}
                </select>
              </Field>
              <div className="text-xs mt-1" style={{ color: C.faint }}>
                Ties this SKU to the color it's finished in, so the crew doesn't have to remember which
                Graphene Stone goes with which product. It prints on the work order.
              </div>
              {p.paintProductId && (
                <Field label="Coats">
                  <input type="number" min="1" style={{ ...inputStyle, width: 80 }} value={p.paintCoats ?? ""} placeholder="1" onChange={(e) => update({ paintCoats: e.target.value })} />
                </Field>
              )}
            </div>
          </>
        )}

        {category === "paint" && (
          <div className="grid grid-cols-2 gap-2">
            <Field label="SF per gallon"><input type="number" style={inputStyle} value={p.sfPerGallon ?? ""} placeholder="250" onChange={(e) => update({ sfPerGallon: e.target.value })} /></Field>
            <Field label="Gallons per bucket"><input type="number" style={inputStyle} value={p.galPerBucket ?? ""} placeholder="1" onChange={(e) => update({ galPerBucket: e.target.value })} /></Field>
          </div>
        )}

        <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <Field label="Reorder at">
            <UnitSwitchInput
              product={p} value={p.reorderPoint || 0} canonicalUnit={canonicalUnit}
              onChange={(v) => update({ reorderPoint: v })}
              displayUnit={reorderUnit} onDisplayUnitChange={setReorderUnit}
              width={110}
            />
          </Field>
          <div className="text-xs mt-1" style={{ color: C.faint }}>Flag this item when on-hand drops to or below this amount — pick whichever unit makes sense (boards, SF, pallets, gallons…).</div>
        </div>

        {isReorderable({ category }) && (
          <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
            <div className="grid gap-2 sm:grid-cols-[1fr_110px]">
              <Field label="Where we buy it (link)">
                <input style={inputStyle} value={p.reorderUrl || ""} placeholder="Paste the Amazon or store page" onChange={(e) => update({ reorderUrl: e.target.value })} />
              </Field>
              <Field label="Usually order">
                <input type="number" min="1" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={p.reorderQty ?? ""} placeholder="1" onChange={(e) => update({ reorderQty: e.target.value })} />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-1.5">
              <ReorderButton product={p} big onOrdered={(t) => update({ lastReorderedAt: t })} />
              <span className="text-xs" style={{ color: C.faint }}>
                {!p.reorderUrl ? "Paste a link and a Reorder button shows on this item and in the list."
                  : /amazon\./i.test(reorderLink(p)) ? `Reorder puts ${Math.max(1, Math.round(Number(p.reorderQty) || 1))} in our Amazon cart. Check out there.`
                  : "Reorder opens this page. Amazon links go straight into the cart."}
              </span>
            </div>
            {/* For the red reorder card that hangs on this item's bin. */}
            <div className="grid gap-2 sm:grid-cols-2 mt-2">
              <Field label="Vendor and part #">
                <input style={inputStyle} value={p.reorderVendor || ""} placeholder="e.g. Uline S-797" onChange={(e) => update({ reorderVendor: e.target.value })} />
              </Field>
              <Field label="Shelf spot">
                <input style={inputStyle} value={p.shelfSpot || ""} placeholder="e.g. Packing shelf, bin 3" onChange={(e) => update({ shelfSpot: e.target.value })} />
              </Field>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-1.5">
              <Btn onClick={() => reorderCardsPdf([p]).save(`reorder-card-${p.sku || p.id}.pdf`)}><QrCode size={14} /> Print reorder card</Btn>
              <span className="text-xs" style={{ color: C.faint }}>A red 4 x 3 inch card for the bin. Scanning it with a phone camera asks for a reorder.</span>
            </div>
          </div>
        )}

        <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: C.gold }}>Process Steps (defaults for this SKU)</div>
          <div className="text-xs mb-2" style={{ color: C.faint }}>Check whatever this product normally goes through — new work order lines for this SKU start with these checked, editable per order.</div>
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-1.5">
            {PROCESS_STEPS.map((st) => (
              <label key={st.id} className="flex items-center gap-1.5 text-xs">
                <input
                  type="checkbox" checked={!!(p.steps && p.steps[st.id])}
                  onChange={(e) => update({ steps: { ...(p.steps || defaultSteps()), [st.id]: e.target.checked } })}
                />
                {st.label}
              </label>
            ))}
          </div>
        </div>

        <Field label="Other notes (bundle sizes, odd conversions, anything else worth remembering)">
          <textarea style={{ ...inputStyle, minHeight: 50 }} value={p.otherNotes || ""} onChange={(e) => update({ otherNotes: e.target.value })} />
        </Field>
      </div>

      {(() => {
        const rows = (invLog || []).filter((a) => a.productId === p.id)
          .sort((a, b) => (b.at || "").localeCompare(a.at || ""));
        return (
          <div className="rounded-sm overflow-hidden mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <div className="px-4 py-3" style={{ borderBottom: `1px solid ${C.kraftDark}`, fontWeight: 800 }}>
              History <span style={{ fontWeight: 400, color: C.faint, fontFamily: MONO, fontSize: 12 }}>({rows.length})</span>
            </div>
            {rows.length === 0 ? (
              <div className="px-4 py-6 text-center text-sm" style={{ color: C.faint }}>
                Nothing recorded yet. Counts, production and receiving all show up here from now on.
              </div>
            ) : rows.slice(0, 40).map((a) => (
              <div key={a.id} className="px-4 py-2 flex items-center justify-between gap-2 text-sm" style={{ borderTop: `1px solid ${C.kraft}` }}>
                <div>
                  <div style={{ fontFamily: MONO, fontSize: 12 }}>
                    {new Date(a.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                    <span style={{ color: C.faint }}> · {ADJ_REASON[a.reason] || a.reason}{a.by ? ` · ${a.by}` : ""}</span>
                  </div>
                  {a.note && <div style={{ fontSize: 12, color: C.faint }}>{a.note}</div>}
                </div>
                <div style={{ fontFamily: MONO, whiteSpace: "nowrap" }}>
                  <span style={{ color: C.faint }}>{num(a.from)} → {num(a.to)}</span>{" "}
                  <span style={{ fontWeight: 800, color: a.delta >= 0 ? C.moss : C.redwood }}>
                    {a.delta >= 0 ? "+" : ""}{num(a.delta)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        );
      })()}

      <div className="flex gap-2 mb-8 flex-wrap">
        <Btn onClick={onDuplicate}><Copy size={13} /> Duplicate</Btn>
        <Btn onClick={() => update({ archived: !p.archived })}>
          {p.archived ? <><RotateCcw size={13} /> Restore</> : <><Archive size={13} /> Archive</>}
        </Btn>
        <Btn onClick={onDelete}><Trash2 size={13} /> Delete permanently</Btn>
      </div>
    </div>
  );
}

/* Every print sheet renders through here — into a portal at the end of
   <body> rather than inside the app tree.

   The old approach hid the app with `visibility: hidden` and floated the
   sheet on top of it. But hidden elements still occupy their full height,
   so the browser still paged out the entire app behind the sheet — and
   because the overlay is position:fixed, the sheet got painted onto every
   one of those pages. That is why one work order came out of the printer
   as several copies. Taking the app out of the printed page box entirely
   gives exactly one copy of whatever is on the sheet. */
/* Close was a dark-on-transparent Btn floating over a dark backdrop on the
   print sheets — effectively invisible — and a small bare X on the forms.
   One control now, readable on either background and big enough to hit on
   a phone. */
function CloseBtn({ onClose, onDark = false, label = "Close" }) {
  return (
    <button
      onClick={onClose}
      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-sm"
      style={{
        fontFamily: MONO, fontSize: 13, fontWeight: 700,
        color: onDark ? "#fff" : C.ink,
        background: onDark ? "transparent" : C.kraft,
        border: `1px solid ${onDark ? "#fff" : C.kraftDark}`,
      }}
    >
      <X size={15} /> {label}
    </button>
  );
}

function PrintPortal({ children }) {
  const hostRef = useRef(null);
  if (!hostRef.current && typeof document !== "undefined") {
    hostRef.current = document.createElement("div");
    hostRef.current.className = "print-portal";
  }
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    document.body.appendChild(host);
    return () => { if (host.parentNode) host.parentNode.removeChild(host); };
  }, []);
  return hostRef.current ? createPortal(children, hostRef.current) : null;
}

const PRINT_CSS = `
  @page { size: letter; margin: 0.4in; }
  @media print {
    /* Only the portal prints. Everything else leaves the page box so it
       cannot generate pages of its own. */
    body > *:not(.print-portal) { display: none !important; }
    .print-overlay {
      position: static !important; overflow: visible !important;
      background: none !important; inset: auto !important; z-index: auto !important;
    }
    .print-shell { max-width: none !important; margin: 0 !important; }
    .print-sheet { padding: 0 !important; }
    .no-print { display: none !important; }
  }
`;

/* Labels are not sheets. A Rollo roll is one 4x1in label per page, so these
   need their own @page size and a hard page break after every label —
   sharing the letter-sized sheet CSS above made the printer offer only
   paper sizes and try to lay the roll out on a page. */
const LABEL_PRINT_CSS = `
  /* No "landscape" keyword here: mixing it with explicit dimensions is
     invalid CSS, so the browser dropped the whole size declaration and fell
     back to letter — which is why the Rollo kept offering paper sizes.
     4in x 1in is already wider than it is tall. */
  @page { size: 4in 1in; margin: 0; }
  @media print {
    body > *:not(.print-portal) { display: none !important; }
    .print-overlay {
      position: static !important; overflow: visible !important;
      background: none !important; inset: auto !important; z-index: auto !important;
    }
    .print-shell { max-width: none !important; margin: 0 !important; }
    .no-print { display: none !important; }
    .label-page, .flabel-page {
      page-break-after: always; break-after: page;
      page-break-inside: avoid; break-inside: avoid;
      border: none !important; margin: 0 !important;
    }
    .label-page:last-child, .flabel-page:last-child { page-break-after: auto; break-after: auto; }
  }
`;

/* A printable count sheet for walking the racks. Everything the counter
   needs is on the page — what the app currently believes is on hand, plus
   blank space to tally against it — so nobody has to carry a phone around
   the yard. One category at a time, because the wood racks and the paint
   shelf get counted on separate trips.

   The on-hand figure is printed deliberately: this is a check against the
   book, not a blind count, and the crew has always worked off the last
   known number. */
function InventoryCountSheet({ products, group, onClose }) {
  useBackLayer(true, onClose);
  const [cat, setCat] = useState(group || "all");

  const rows = products
    .filter((p) => !p.archived && !isService(p))
    .filter((p) => (cat === "all" ? true : (p.category || "wood") === cat))
    .slice()
    .sort(bySkuFavoritesFirst);

  // Same two units the Inventory table shows for this SKU, so the sheet
  // and the screen never disagree about what a number means.
  const onHandLine = (p) => {
    if (isShelfStock(p)) return `${num(p.onHand)} ${p.unitLabel || "ea"}`;
    const canonical = canonicalUnitFor(p);
    const opts = unitOptionsFor(p);
    const saved = (p.displayUnits || []).filter((u) => opts.includes(u));
    const units = (saved.length ? saved : defaultUnitsFor(p)).filter(Boolean);
    return units.map((u) => `${fmtConv(convertQty(p, p.onHand, canonical, u))} ${unitLabel(u)}`).join("   ·   ");
  };
  // Only print a square-foot figure when the SKU genuinely converts to SF.
  // convertQty falls back 1:1 otherwise, which would print "2 gal = 2 SF"
  // and put a number on the sheet that means nothing.
  const hasSF = (p) => canonicalUnitFor(p) === "sf" || Object.keys(buildUnitGraph(p)).includes("sf");
  const sfOf = (p) => (hasSF(p) ? convertQty(p, p.onHand, canonicalUnitFor(p), "sf") : null);

  // Pallets and boards are how wood gets counted. Paint and packaging come
  // off the shelf in their own units, so those sheets get their own boxes.
  const boxLabels = (p) => {
    const c = (p && p.category) || cat;
    const labels =
      c === "paint" ? ["Total gallons", "Total quarts", "Total units"]
      : SHELF_CATS.includes(c) ? [`Total ${(p && p.unitLabel) || "units"}`, "Total boxes", "Total units"]
      : ["Total pallets", "Total units", "Total boards"];
    // A SKU counted in "units" would otherwise get two identical boxes.
    return [...new Set(labels)];
  };

  const catLabel = { all: "All categories", wood: "Wood", milled: "Milled wood", paint: "Paint", packing: "Packaging" }[cat] || cat;
  const sfTotal = rows.reduce((s, p) => s + (sfOf(p) || 0), 0);
  const sfCount = rows.filter((p) => sfOf(p) != null).length;

  const Box = ({ label, height = 22 }) => (
    <div style={{ flex: 1 }}>
      <div style={{ fontSize: 7.5, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 2 }}>{label}</div>
      <div style={{ border: "1px solid #000", height, background: "#fff" }} />
    </div>
  );

  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{PRINT_CSS}</style>

      <div className="max-w-4xl mx-auto my-8 print-shell">
        <div className="flex flex-wrap justify-between items-center gap-2 mb-3 no-print">
          <div className="flex flex-wrap items-center gap-2">
            {[["all", "All"], ["wood", "Wood"], ["milled", "Milled"], ["paint", "Paint"], ["packing", "Packaging"], ["supplies", "Supplies"], ["gear", "Gear"], ["blades", "Blades"], ["onetime", "One-time"]].map(([id, label]) => (
              <button
                key={id} onClick={() => setCat(id)}
                className="px-3 py-1.5 rounded-sm text-xs"
                style={{ fontFamily: MONO, background: cat === id ? "#fff" : "transparent", color: cat === id ? C.ink : "#fff", border: "1px solid #fff" }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <Btn kind="primary" onClick={() => window.print()}><Printer size={13} /> Print</Btn>
            <CloseBtn onClose={onClose} onDark />
          </div>
        </div>

        <div id="count-print-root" className="print-sheet" style={{ background: "#fff", color: "#000", padding: "0.3in", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}>
          <div className="flex items-end justify-between" style={{ borderBottom: "3px solid #000", paddingBottom: 8, marginBottom: 10 }}>
            <div>
              <div style={{ fontSize: 21, fontWeight: 900, letterSpacing: -0.3 }}>INVENTORY COUNT SHEET</div>
              <div style={{ fontSize: 11, marginTop: 3 }}>{catLabel} — {rows.length} item{rows.length === 1 ? "" : "s"}</div>
            </div>
            <div style={{ fontSize: 10, textAlign: "right", lineHeight: 1.7 }}>
              <div>Printed {new Date().toLocaleString("en-US")}</div>
              <div>Counted by ______________________</div>
              <div>Date ______________  Time __________</div>
            </div>
          </div>

          {rows.length === 0 && <div style={{ fontSize: 12 }}>Nothing in this category.</div>}

          {rows.map((p) => {
            const sf = sfOf(p);
            const rw = Number(p.reworkQty) || 0, wst = Number(p.wasteQty) || 0;
            return (
              <div key={p.id} style={{ border: "1px solid #000", marginBottom: 7, breakInside: "avoid", pageBreakInside: "avoid" }}>
                <div className="flex justify-between items-baseline" style={{ background: "#ececec", borderBottom: "1px solid #000", padding: "3px 6px", gap: 10 }}>
                  <div style={{ minWidth: 0 }}>
                    <span style={{ fontFamily: MONO, fontWeight: 900, fontSize: 13 }}>{p.sku}</span>
                    <span style={{ fontSize: 10.5, marginLeft: 8 }}>{p.name}</span>
                  </div>
                  <div style={{ fontSize: 9.5, textAlign: "right", whiteSpace: "nowrap" }}>
                    <strong>On book:</strong> {onHandLine(p)}
                    {sf != null && <>{"  |  "}<strong>≈ SF:</strong> {fmtConv(sf)}</>}
                  </div>
                </div>

                <div className="flex" style={{ fontSize: 8.5, padding: "2px 6px", gap: 18, borderBottom: "1px dotted #999" }}>
                  <span>Rework on book: <strong>{num(rw)}</strong>{p.reworkNote ? ` — ${p.reworkNote}` : ""}</span>
                  <span>Waste on book: <strong>{num(wst)}</strong>{p.wasteNote ? ` — ${p.wasteNote}` : ""}</span>
                </div>

                <div style={{ padding: "4px 6px 6px" }}>
                  <div style={{ fontSize: 7.5, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 2 }}>Tick marks</div>
                  <div style={{ border: "1px solid #000", height: 54, background: "#fff" }} />
                  <div className="flex" style={{ gap: 12, marginTop: 5 }}>
                    {boxLabels(p).map((l) => <Box key={l} label={l} />)}
                  </div>
                </div>
              </div>
            );
          })}

          {rows.length > 0 && (
            <div style={{ border: "2px solid #000", marginTop: 12, padding: "6px 8px", breakInside: "avoid", pageBreakInside: "avoid" }}>
              <div className="flex justify-between items-baseline" style={{ marginBottom: 5 }}>
                <div style={{ fontSize: 12, fontWeight: 900, letterSpacing: 0.4 }}>SHEET TOTALS — {catLabel.toUpperCase()}</div>
                <div style={{ fontSize: 9 }}>
                  On book: {sfCount > 0 ? `≈ ${fmtConv(sfTotal)} SF across ${sfCount} SKU${sfCount === 1 ? "" : "s"} · ` : ""}
                  {rows.length} SKU{rows.length === 1 ? "" : "s"} on this sheet
                </div>
              </div>
              <div className="flex" style={{ gap: 12 }}>
                {boxLabels(null).map((l) => <Box key={l} label={l} height={26} />)}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

/* The count sheet above is paper — this is the same walk done on a phone.
   Stock sits on the rack as whole pallets plus a loose remainder, so it
   gets counted that way: tick the pallets off one at a time, type the
   leftover boards, and the row does the multiplication. Nothing is
   written until Commit, and only rows actually touched are written at
   all — an untouched SKU is one nobody counted, which is different from
   one counted at zero. */
function InventoryCountEntry({ products, group, onCommit, onClose }) {
  useBackLayer(true, onClose);
  const [cat, setCat] = useState(group || "all");
  // { [productId]: { pallets, loose } } — strings, so a half-typed "1" in
  // the loose box doesn't get coerced to a count mid-keystroke.
  const [entries, setEntries] = useState({});

  const rows = products
    .filter((p) => !p.archived && !isService(p))
    .filter((p) => (cat === "all" ? true : (p.category || "wood") === cat))
    .slice()
    .sort(bySkuFavoritesFirst);

  const entryOf = (id) => entries[id] || { pallets: "", loose: "" };
  // Always derives from the latest state, never the render that drew the
  // button: someone ticking off a rack taps faster than React re-renders,
  // and reading the closed-over value made eight taps land as one.
  const setEntry = (id, patch) => setEntries((prev) => {
    const cur = prev[id] || { pallets: "", loose: "" };
    return { ...prev, [id]: { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) } };
  });
  const touched = (id) => {
    const e = entries[id];
    return !!e && (String(e.pallets).trim() !== "" || String(e.loose).trim() !== "");
  };
  const hasPallets = (p) => unitReaches(p, canonicalUnitFor(p), "pallet");

  // Counted total in the unit on-hand is stored in.
  const countedOf = (p) => {
    const e = entryOf(p.id);
    const canonical = canonicalUnitFor(p);
    const pal = Number(e.pallets) || 0;
    const loose = Number(e.loose) || 0;
    const fromPallets = hasPallets(p) ? convertQty(p, pal, "pallet", canonical) : 0;
    const fromLoose = canonical === "board" ? loose : convertQty(p, loose, "board", canonical);
    return fromPallets + fromLoose;
  };

  const countedRows = rows.filter((p) => touched(p.id));
  const commit = () => {
    if (!countedRows.length) return;
    const next = new Map(countedRows.map((p) => [p.id, countedOf(p)]));
    onCommit(products.map((p) => (next.has(p.id) ? { ...p, onHand: next.get(p.id) } : p)));
    onClose();
  };

  const Tick = ({ label, onClick }) => (
    <button
      onClick={onClick}
      className="rounded-sm"
      style={{ width: 34, height: 34, border: `1px solid ${C.kraftDark}`, background: "#fff", fontFamily: MONO, fontSize: 17, fontWeight: 800, lineHeight: 1 }}
    >{label}</button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-auto p-3" style={{ background: "rgba(0,0,0,0.45)" }}>
      <div className="rounded-sm w-full max-w-2xl my-4" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center justify-between px-4 py-3" style={{ background: C.ink, color: "#fff" }}>
          <div style={{ fontWeight: 800, fontSize: 15 }}>Enter counts</div>
          <button onClick={onClose}><X size={18} /></button>
        </div>

        <div className="px-4 pt-3 flex flex-wrap gap-2">
          {[["all", "All"], ["wood", "Wood"], ["milled", "Milled"], ["paint", "Paint"], ["packing", "Packaging"], ["supplies", "Supplies"], ["gear", "Gear"], ["blades", "Blades"], ["onetime", "One-time"]].map(([id, label]) => (
            <button
              key={id} onClick={() => setCat(id)}
              className="px-3 py-1.5 rounded-sm text-xs"
              style={{ fontFamily: MONO, background: cat === id ? C.ink : "transparent", color: cat === id ? "#fff" : C.faint, border: `1px solid ${cat === id ? C.ink : C.kraftDark}` }}
            >{label}</button>
          ))}
        </div>

        <div className="p-4 space-y-2">
          {rows.map((p) => {
            const canonical = canonicalUnitFor(p);
            const e = entryOf(p.id);
            const book = Number(p.onHand) || 0;
            const counted = countedOf(p);
            const diff = counted - book;
            const on = touched(p.id);
            const pal = hasPallets(p);
            return (
              <div key={p.id} className="rounded-sm px-3 py-2" style={{ background: C.panel, border: `1px solid ${on ? (diff === 0 ? C.moss : C.warn) : C.kraft}` }}>
                <div className="flex items-baseline justify-between gap-2">
                  <div style={{ fontWeight: 800, fontSize: 14 }}>{p.sku}</div>
                  <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
                    book {num(book)} {unitLabel(canonical)}
                    {pal ? ` · ${fmtConv(convertQty(p, book, canonical, "pallet"))} pallets` : ""}
                  </div>
                </div>
                <div className="flex flex-wrap items-end gap-3 mt-2">
                  {pal && (
                    <div>
                      <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: 0.6, color: C.faint, marginBottom: 3 }}>Pallets</div>
                      <div className="flex items-center gap-1.5">
                        <Tick label="−" onClick={() => setEntry(p.id, (cur) => ({ pallets: String(Math.max(0, (Number(cur.pallets) || 0) - 1)) }))} />
                        <input
                          inputMode="numeric" value={e.pallets}
                          onChange={(ev) => setEntry(p.id, { pallets: ev.target.value })}
                          style={{ ...inputStyle, width: 58, textAlign: "center", fontFamily: MONO, fontWeight: 800, fontSize: 16 }}
                          placeholder="0"
                        />
                        <Tick label="+" onClick={() => setEntry(p.id, (cur) => ({ pallets: String((Number(cur.pallets) || 0) + 1) }))} />
                      </div>
                    </div>
                  )}
                  <div>
                    <div style={{ fontSize: 9.5, textTransform: "uppercase", letterSpacing: 0.6, color: C.faint, marginBottom: 3 }}>
                      {pal ? "Loose boards" : unitLabel(canonical)}
                    </div>
                    <input
                      inputMode="numeric" value={e.loose}
                      onChange={(ev) => setEntry(p.id, { loose: ev.target.value })}
                      style={{ ...inputStyle, width: 88, fontFamily: MONO, fontSize: 15 }}
                      placeholder="0"
                    />
                  </div>
                  {on && (
                    <div style={{ fontFamily: MONO, fontSize: 12, paddingBottom: 6, color: diff === 0 ? C.moss : C.warn }}>
                      = {num(counted)} {unitLabel(canonical)}
                      {diff === 0 ? " · matches" : ` · ${diff > 0 ? "+" : ""}${num(diff)} vs book`}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="px-4 pb-4 flex items-center gap-3">
          <Btn kind="primary" onClick={commit} disabled={!countedRows.length} big>
            <Check size={16} /> Commit {countedRows.length || ""} count{countedRows.length === 1 ? "" : "s"}
          </Btn>
          <Btn onClick={onClose}>Cancel</Btn>
          <span className="text-xs" style={{ color: C.faint }}>Untouched rows are left alone.</span>
        </div>
      </div>
    </div>
  );
}

/* Which species a wood item is (Ero, Dec 14). SKUs lead with the species
   code now: DF- Doug fir, MWD- mushroom wood, RW- redwood. Older redwood
   SKUs have no code, so any other wood or milled item counts as redwood,
   except cedar. */
const SPECIES = [["all", "All species"], ["rw", "Redwood"], ["df", "Doug fir"], ["mwd", "Mushroom wood"]];
function speciesOf(p) {
  const sku = String(p?.sku || "").trim().toUpperCase();
  const name = String(p?.name || "");
  if (/^DF-/.test(sku) || /doug/i.test(sku) || /doug/i.test(name)) return "df";
  if (/^MWD-/.test(sku) || /mushroom/i.test(name)) return "mwd";
  if (/cedar/i.test(sku) || /cedar/i.test(name)) return "other";
  return ["wood", "milled"].includes(p?.category || "wood") ? "rw" : "other";
}

function InventoryTab({ products, onChange, invLog, activeId, setActiveId, workOrders = [], reorders = [], onReordersChange, me }) {
  const [group, setGroup] = useState("all");
  const [species, setSpecies] = useState("all");
  const [pinnedId, setPinnedId] = useState(null);
  const [countSheetOpen, setCountSheetOpen] = useState(false);
  const [countEntryOpen, setCountEntryOpen] = useState(false);
  const active = products.find((p) => p.id === activeId) || null;
  useBackLayer(!!active, () => setActiveId(null));
  // What open work orders still need of each item, in the same unit as
  // on hand, and what's left after them (Ero, Dec 8). Lines already marked
  // done, and packed or shipped orders, have taken their wood already.
  // Paint uses the same gallons-per-order math as the paint alert. This
  // has to sit above the early return for the detail view: React needs the
  // same hooks every render or the screen goes white.
  const committed = useMemo(() => {
    const out = {};
    const add = (id, qty, num, unit) => {
      if (!(qty > 0)) return;
      const e = out[id] || (out[id] = { qty: 0, orders: [], unit });
      e.qty += qty;
      if (num && !e.orders.includes(num)) e.orders.push(num);
    };
    (workOrders || []).filter((w) => ACTIVE_WO_STATUSES.includes(w.status)).forEach((w) => {
      (w.lines || []).forEach((l) => {
        if (l.done || !l.productId) return;
        const prod = products.find((x) => x.id === l.productId);
        if (!prod || isService(prod)) return;
        // An item with no square-feet size (raw fir counted in 2x12s, say)
        // can't turn an order's square feet into its own count, so it shows
        // the square feet and no "available" figure rather than a wrong one.
        const canon = canonicalUnitFor(prod);
        if (canon !== "sf" && !hasSF(prod)) add(prod.id, Number(l.qtySF) || 0, w.number, "sf");
        else add(prod.id, convertQty(prod, Number(l.qtySF) || 0, "sf", canon), w.number, countsByPiece(prod) ? "pcs" : canon);
      });
    });
    paintNeeds(workOrders, products).forEach((n) => n.paint && add(n.paint.id, n.gallons, n.wo.number));
    return out;
  }, [workOrders, products]);

  // A change made here is someone looking at the shelf, so it lands in the
  // history as a count rather than an anonymous edit.
  const updateOne = (p) => onChange(products.map((x) => (x.id === p.id ? p : x)), { reason: "count" });
  const remove = (id) => { onChange(products.filter((p) => p.id !== id)); setActiveId(null); };
  const add = () => {
    // Starts in whichever tab you're on, so a new item from Gear is gear.
    const p = { id: uid(), sku: "NEW-SKU", name: "New item", kind: "board", category: group === "all" ? "wood" : group, unitLabel: "ea", onHand: 0 };
    onChange([p, ...products]);
    setPinnedId(p.id);
    setActiveId(p.id);
  };
  // Same spec, different size or color — identity and stock deliberately
  // not carried over, since copying on-hand would invent stock.
  const duplicate = (src) => {
    const copy = { ...src, id: uid(), sku: `${src.sku}-COPY`, onHand: 0, favorite: false, lastReorderedAt: null };
    delete copy.groupId;
    onChange([copy, ...products]);
    setPinnedId(copy.id);
    setActiveId(copy.id);
  };

  if (active) {
    return (
      <InventoryDetail
        product={active} products={products} invLog={invLog} onChange={updateOne}
        onBack={() => setActiveId(null)}
        onDelete={() => remove(active.id)}
        onDuplicate={() => duplicate(active)}
      />
    );
  }

  const sfEquivalent = (p) => (isShelfStock(p) || isService(p) ? 0 : convertQty(p, p.onHand, canonicalUnitFor(p), "sf"));
  const needsReorder = (p) => Number(p.reorderPoint) > 0 && (Number(p.onHand) || 0) <= Number(p.reorderPoint);
  const speciesOn = (group === "wood" || group === "milled") && species !== "all";
  const filtered = products
    .filter((p) => (group === "all" ? true : (p.category || "wood") === group))
    .filter((p) => (speciesOn ? speciesOf(p) === species : true))
    .slice()
    .sort(bySkuFavoritesFirst);


  const columns = [
    {
      id: "sku", label: "SKU",
      render: (p) => (
        <span className="flex items-center gap-1.5">
          <button
            onClick={(e) => { e.stopPropagation(); updateOne({ ...p, favorite: !p.favorite }); }}
            title={p.favorite ? "Unfavorite" : "Favorite — keeps it at the top of every picker"}
            style={{ color: p.favorite ? C.gold : C.kraftDark }}
          >
            <Star size={13} fill={p.favorite ? C.gold : "none"} />
          </button>
          <span style={{ fontFamily: MONO, fontWeight: 700 }}>{p.sku}</span>
        </span>
      ),
      sortValue: (p) => `${p.favorite ? "0" : "1"}${p.sku || ""}`,
    },
    { id: "name", label: "Name", render: (p) => p.name || "—", sortValue: (p) => p.name || "" },
    {
      id: "category", label: "Category",
      render: (p) => <span className="text-xs px-1.5 rounded-sm" style={{ background: C.kraft, color: C.faint, fontFamily: MONO }}>{p.category || "wood"}</span>,
      sortValue: (p) => p.category || "wood",
    },
    {
      // Editable straight from the list — two boxes, each with its own unit,
      // so you can count in whatever the pallet is actually stacked in.
      id: "onHand", label: "On hand",
      render: (p) => (isService(p) ? (
        <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>not stocked</span>
      ) : isShelfStock(p) ? (
        <span className="flex items-center gap-1">
          <input
            type="number"
            style={{ ...inputStyle, width: 78, padding: "4px 6px", textAlign: "right", fontFamily: MONO, fontWeight: 700 }}
            value={p.onHand ?? ""}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => updateOne({ ...p, onHand: e.target.value })}
          />
          <input
            style={{ ...inputStyle, width: 62, padding: "4px 6px", fontSize: 11 }}
            value={p.unitLabel || ""} placeholder="rolls"
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => updateOne({ ...p, unitLabel: e.target.value })}
          />
          <StepButtons product={p} value={p.onHand} onChange={(v) => updateOne({ ...p, onHand: v })} />
        </span>
      ) : (
        <TwoUnitCell
          product={p} value={p.onHand}
          onChange={(v) => updateOne({ ...p, onHand: v })}
          onUnitsChange={(u) => updateOne({ ...p, displayUnits: u })}
        />
      )),
      sortValue: (p) => Number(p.onHand) || 0,
    },
    {
      id: "committed", label: "Committed",
      render: (p) => {
        const c = committed[p.id];
        if (!c) return <span style={{ color: C.kraftDark }}>—</span>;
        return (
          <span style={{ fontFamily: MONO, fontSize: 12 }} title={c.orders.join(", ")}>
            {num(c.qty, p.category === "paint" ? 1 : 0)} <span style={{ color: C.faint, fontSize: 10.5 }}>{unitLabel(c.unit || canonicalUnitFor(p))}</span>
          </span>
        );
      },
      sortValue: (p) => committed[p.id]?.qty || 0,
    },
    {
      id: "available", label: "Available",
      render: (p) => {
        if (isService(p)) return "—";
        const c = committed[p.id];
        if (!c || (c.unit === "sf" && canonicalUnitFor(p) !== "sf")) return <span style={{ color: C.kraftDark }}>—</span>;
        const left = (Number(p.onHand) || 0) - c.qty;
        return (
          <span style={{ fontFamily: MONO, fontSize: 12, fontWeight: 800, color: left < 0 ? C.redwood : C.moss || C.ink }}>
            {left < 0 ? "−" : ""}{num(Math.abs(left), p.category === "paint" ? 1 : 0)}
            {left < 0 && <span style={{ fontSize: 10.5, fontWeight: 700 }}> short</span>}
          </span>
        );
      },
      sortValue: (p) => (committed[p.id] && !(committed[p.id].unit === "sf" && canonicalUnitFor(p) !== "sf") ? (Number(p.onHand) || 0) - committed[p.id].qty : Infinity),
    },
    {
      id: "cond", label: "Rework / Waste",
      render: (p) => {
        const r = Number(p.reworkQty) || 0, w = Number(p.wasteQty) || 0;
        if (!r && !w) return <span style={{ color: C.kraftDark }}>—</span>;
        return (
          <span style={{ fontFamily: MONO, fontSize: 12 }} title={[p.reworkNote, p.wasteNote].filter(Boolean).join(" · ")}>
            {r ? <span style={{ color: C.gold }}>{num(r)} rw</span> : null}
            {r && w ? <span style={{ color: C.kraftDark }}> · </span> : null}
            {w ? <span style={{ color: C.redwood }}>{num(w)} wst</span> : null}
          </span>
        );
      },
      sortValue: (p) => (Number(p.reworkQty) || 0) + (Number(p.wasteQty) || 0),
    },
    {
      id: "sf", label: "≈ SF",
      render: (p) => (isShelfStock(p) || isService(p) ? "—" :<span style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>{num(sfEquivalent(p), 0)}</span>),
      sortValue: (p) => sfEquivalent(p),
    },
    {
      id: "flag", label: "",
      render: (p) => (needsReorder(p) ? (
        <span className="text-xs flex items-center gap-1" style={{ color: C.redwood, fontFamily: MONO }}><AlertTriangle size={11} /> reorder</span>
      ) : null),
      sortValue: (p) => (needsReorder(p) ? 0 : 1),
    },
    {
      id: "buy", label: "",
      render: (p) => (isReorderable(p) ? (
        <ReorderButton product={p} onOrdered={(t) => updateOne({ ...p, lastReorderedAt: t })} />
      ) : null),
    },
    {
      id: "dup", label: "",
      render: (p) => (
        <button onClick={(e) => { e.stopPropagation(); duplicate(p); }} title="Duplicate this item" className="opacity-40 hover:opacity-100">
          <Copy size={13} />
        </button>
      ),
    },
  ];

  return (
    <div className="max-w-5xl mx-auto">
      <div className="flex items-center justify-between mb-3">
        <div style={{ fontWeight: 800, fontSize: 18 }}>Inventory</div>
        <div className="flex gap-2">
          <Btn onClick={() => setCountEntryOpen(true)}><ClipboardList size={14} /> Enter counts</Btn>
          <Btn onClick={() => setCountSheetOpen(true)}><Printer size={14} /> Count sheet</Btn>
          {/* Red reorder cards for every shelf item on this tab, six to a page. */}
          <Btn
            title="Print red reorder cards for the shelf items on this tab"
            onClick={() => {
              const items = filtered.filter((p) => isReorderable(p) && !p.archived);
              if (!items.length) { window.alert("No shelf items here. Reorder cards are for packaging, supplies, gear, blades and one-time items."); return; }
              reorderCardsPdf(items).save(`reorder-cards-${today()}.pdf`);
            }}
          >
            <QrCode size={14} /> Reorder cards
          </Btn>
          <Btn kind="primary" onClick={add}><Plus size={14} /> New item</Btn>
        </div>
      </div>
      <ReorderRequests
        reorders={reorders} products={products} me={me}
        onChange={(v) => onReordersChange && onReordersChange(v)}
        onOrdered={(p, t) => updateOne({ ...p, lastReorderedAt: t })}
      />
      <div className="flex flex-wrap items-center gap-2 mb-3">
        {[["all", "All"], ["wood", "Wood"], ["milled", "Milled"], ["paint", "Paint"], ["packing", "Packaging"], ["supplies", "Supplies"], ["gear", "Gear"], ["blades", "Blades"], ["onetime", "One-time"], ["service", "Services"]].map(([id, label]) => (
          <button
            key={id} onClick={() => setGroup(id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: group === id ? C.ink : "transparent", color: group === id ? "#fff" : C.faint, border: `1px solid ${group === id ? C.ink : C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
      </div>
      {/* Species, for wood and milled: redwood, Doug fir or mushroom wood. */}
      {(group === "wood" || group === "milled") && (
        <div className="flex flex-wrap items-center gap-2 mb-3 pl-3" style={{ borderLeft: `2px solid ${C.kraftDark}` }}>
          {SPECIES.map(([id, label]) => (
            <button
              key={id} onClick={() => setSpecies(id)}
              className="px-3 py-1 rounded-sm text-xs"
              style={{ fontFamily: MONO, background: species === id ? C.ink : "transparent", color: species === id ? "#fff" : C.faint, border: `1px solid ${species === id ? C.ink : C.kraftDark}` }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <DataTable
        items={filtered} setItems={null} columns={columns}
        onRowClick={(p) => setActiveId(p.id)}
        searchable searchText={(p) => [p.sku, p.name, p.category].filter(Boolean).join(" ")}
        pinnedId={pinnedId}
        isArchived={(p) => !!p.archived}
        onToggleArchive={(p) => updateOne({ ...p, archived: !p.archived })}
        emptyText="No inventory items yet."
      />
      {countSheetOpen && (
        <InventoryCountSheet products={products} group={group} onClose={() => setCountSheetOpen(false)} />
      )}
      {countEntryOpen && (
        <InventoryCountEntry
          products={products} group={group}
          onCommit={(next) => onChange(next, { reason: "count", note: "Physical count" })}
          onClose={() => setCountEntryOpen(false)}
        />
      )}
    </div>
  );
}
/* An open log survives the app being closed.

   Everything on a log form lives in React state, which the browser throws
   away the moment the app is shut — so a batch someone had half filled in,
   timer running, came back blank the next morning. This mirrors the draft
   into localStorage on every change. localStorage writes are synchronous,
   so unlike the Supabase save (a network round trip that gets canceled
   mid-flight when the page goes away) it survives even an abrupt kill.

   The clock stores the moment it was started rather than a running count
   of seconds, so time keeps accruing while the app is closed — which is
   what actually happened on the floor. */
function useDraft(key) {
  const readDraft = () => {
    try { return JSON.parse(localStorage.getItem(key) || "null") || {}; }
    catch { return {}; }
  };
  const savedRef = useRef(null);
  if (savedRef.current === null) savedRef.current = readDraft();

  const save = (patch) => {
    try {
      const next = { ...readDraft(), ...patch };
      localStorage.setItem(key, JSON.stringify(next));
    } catch { /* private browsing or a full quota — the form still works */ }
  };
  const clear = () => { try { localStorage.removeItem(key); } catch { /* nothing to clean up */ } };
  return { saved: savedRef.current, save, clear };
}

/* A stopwatch that can be handed a draft to resume from. */
function useStopwatch(resume) {
  // A clock that was running when the app closed keeps counting: elapsed is
  // measured from the stored start time, not frozen at the last render.
  const [running, setRunning] = useState(() => !!resume?.running);
  const [elapsed, setElapsed] = useState(() => {
    if (resume?.running && resume.startedAt) return Math.max(0, Math.floor((Date.now() - resume.startedAt) / 1000));
    return Math.max(0, Math.round(Number(resume?.elapsed) || 0));
  });
  const startRef = useRef(resume?.running && resume.startedAt ? resume.startedAt : null);
  const timerRef = useRef(null);

  useEffect(() => {
    if (!running) return;
    const raf = typeof window !== "undefined" && window.requestAnimationFrame;
    const caf = typeof window !== "undefined" && window.cancelAnimationFrame;
    if (raf && caf) {
      const tick = () => {
        setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
        timerRef.current = raf(tick);
      };
      timerRef.current = raf(tick);
      return () => caf(timerRef.current);
    }
    timerRef.current = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startRef.current) / 1000));
    }, 250);
    return () => clearInterval(timerRef.current);
  }, [running]);

  const start = () => { startRef.current = Date.now() - elapsed * 1000; setRunning(true); };
  const pause = () => setRunning(false);
  const reset = () => { setRunning(false); setElapsed(0); startRef.current = null; };
  const setManual = (seconds) => {
    const v = Math.max(0, Math.round(seconds));
    setElapsed(v);
    if (running) startRef.current = Date.now() - v * 1000;
  };

  // What a draft needs to bring this clock back exactly as it was.
  const snapshot = { running, elapsed, startedAt: startRef.current };

  return { running, elapsed, start, pause, reset, setManual, snapshot };
}

const QR = (() => {
  const SIZE = 21;

  const EXP = new Array(256), LOG = new Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x = x << 1; if (x & 0x100) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];

  function rsGeneratorPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }
  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const res = data.concat(new Array(ecLen).fill(0));
    for (let i = 0; i < data.length; i++) {
      const coef = res[i];
      if (coef !== 0) {
        for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return res.slice(data.length);
  }

  function encodeDataV1(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    const totalDataCw = 19;
    const bits = [];
    const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    push(0b0100, 4);
    push(bytes.length, 8);
    for (const b of bytes) push(b, 8);
    const remaining = totalDataCw * 8 - bits.length;
    push(0, Math.max(0, Math.min(4, remaining)));
    while (bits.length % 8 !== 0) bits.push(0);
    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      dataBytes.push(byte);
    }
    const padBytes = [0xec, 0x11];
    let p = 0;
    while (dataBytes.length < totalDataCw) { dataBytes.push(padBytes[p % 2]); p++; }
    return dataBytes;
  }

  function buildFunctionPatterns() {
    const matrix = Array.from({ length: SIZE }, () => new Array(SIZE).fill(null));
    const set = (r, c, v) => { matrix[r][c] = v; };

    function placeFinderAt(topRow, topCol) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = topRow + dr, c = topCol + dc;
          if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) continue;
          let v = 0;
          const inCore = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          if (inCore) {
            const onOuterRing = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const onInnerBlock = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            v = (onOuterRing || onInnerBlock) ? 1 : 0;
          }
          set(r, c, v);
        }
      }
    }
    placeFinderAt(0, 0);
    placeFinderAt(0, SIZE - 7);
    placeFinderAt(SIZE - 7, 0);

    for (let i = 8; i < SIZE - 8; i++) {
      const v = i % 2 === 0 ? 1 : 0;
      set(6, i, v);
      set(i, 6, v);
    }
    return matrix;
  }

  function placeData(matrix, finalBytes, maskFn) {
    let inc = -1;
    let row = SIZE - 1;
    let bitIndex = 7;
    let byteIndex = 0;
    const dataLen = finalBytes.length;

    for (let colCounter = SIZE - 1; colCounter > 0; colCounter -= 2) {
      let col = colCounter;
      if (col <= 6) col -= 1;
      const colRange = [col, col - 1];
      while (true) {
        for (const c of colRange) {
          if (matrix[row][c] === null) {
            let dark = false;
            if (byteIndex < dataLen) dark = ((finalBytes[byteIndex] >> bitIndex) & 1) === 1;
            if (maskFn(row, c)) dark = !dark;
            matrix[row][c] = dark ? 1 : 0;
            bitIndex -= 1;
            if (bitIndex === -1) { byteIndex += 1; bitIndex = 7; }
          }
        }
        row += inc;
        if (row < 0 || SIZE <= row) { row -= inc; inc = -inc; break; }
      }
    }
  }

  function placeFormatInfo(matrix, bits) {
    for (let i = 0; i < 15; i++) {
      const mod = (bits >> i) & 1;
      if (i < 6) matrix[i][8] = mod;
      else if (i < 8) matrix[i + 1][8] = mod;
      else matrix[SIZE - 15 + i][8] = mod;
    }
    for (let i = 0; i < 15; i++) {
      const mod = (bits >> i) & 1;
      if (i < 8) matrix[8][SIZE - i - 1] = mod;
      else if (i < 9) matrix[8][15 - i - 1 + 1] = mod;
      else matrix[8][15 - i - 1] = mod;
    }
    matrix[SIZE - 8][8] = 1;
  }

  const G15 = 0b10100110111;
  const G15_MASK = 0b101010000010010;
  function bchDigit(data) { let d = 0; while (data !== 0) { d++; data >>>= 1; } return d; }
  function bchTypeInfo(data) {
    let d = data << 10;
    while (bchDigit(d) - bchDigit(G15) >= 0) d ^= G15 << (bchDigit(d) - bchDigit(G15));
    return ((data << 10) | d) ^ G15_MASK;
  }

  function encode(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text ?? "")));
    if (bytes.length > 16) {
      throw new Error(`QR payload too long for version 1 (${bytes.length} bytes, max 16): ${text}`);
    }
    const data = encodeDataV1(String(text ?? ""));
    const ec = rsEncode(data, 7);
    const final = data.concat(ec);
    const matrix = buildFunctionPatterns();
    const bits = bchTypeInfo((1 << 3) | 0);
    placeFormatInfo(matrix, bits);
    const maskFn = (r, c) => (r + c) % 2 === 0;
    placeData(matrix, final, maskFn);
    for (let r = 0; r < SIZE; r++) for (let c = 0; c < SIZE; c++) if (matrix[r][c] === null) matrix[r][c] = 0;
    return { size: SIZE, matrix };
  }

  return { encode };
})();

function QRCode({ value, size = 96 }) {
  const { matrix, size: modules } = useMemo(() => {
    try { return QR.encode(String(value || "")); }
    catch (e) { return { matrix: null, size: 0 }; }
  }, [value]);
  if (!matrix) return <div style={{ width: size, height: size, background: C.kraft, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, color: C.faint }}>QR error</div>;
  const cell = size / modules;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${modules} ${modules}`} style={{ background: "#fff" }}>
      {matrix.map((row, r) => row.map((v, c) => v ? <rect key={`${r}-${c}`} x={c} y={r} width={1.02} height={1.02} fill="#000" /> : null))}
    </svg>
  );
}

function VendorsTab({ suppliers, onChange }) {
  const [openId, setOpenId] = useState(null);
  useBackLayer(!!openId, () => setOpenId(null));
  const [pinnedId, setPinnedId] = useState(null);
  const [sortBy, setSortBy] = useState("name");
  const [showHidden, setShowHidden] = useState(false);
  const update = (id, patch) => onChange(suppliers.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  const remove = (id) => onChange(suppliers.filter((s) => s.id !== id));
  const add = () => {
    const v = { id: uid(), name: "New vendor", altName: "", code: "", contact: "", phone: "", email: "", address: "", city: "", hidden: false, favorite: false, accountOwner: "", crews: "", has1099: false, payMethod: "", notes: "", pricing: {}, priceNotes: "" };
    onChange([v, ...suppliers]);
    setOpenId(v.id);
    setPinnedId(v.id);
  };

  const shown = suppliers
    .filter((s) => showHidden || !s.hidden)
    .slice()
    .sort((a, b) => {
      if (a.id === pinnedId) return -1;
      if (b.id === pinnedId) return 1;
      const favDiff = Number(!!b.favorite) - Number(!!a.favorite);
      if (favDiff !== 0) return favDiff;
      const av = (sortBy === "city" ? a.city : a.name) || "";
      const bv = (sortBy === "city" ? b.city : b.name) || "";
      return av.localeCompare(bv);
    });
  const hiddenCount = suppliers.filter((s) => s.hidden).length;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <Btn kind="primary" onClick={add}><Plus size={14} /> Add vendor</Btn>
        <span className="text-xs" style={{ color: C.faint, fontFamily: MONO, marginLeft: 8 }}>SORT BY</span>
        {[["name", "Name"], ["city", "City"]].map(([id, label]) => (
          <button
            key={id} onClick={() => setSortBy(id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: sortBy === id ? C.ink : "transparent", color: sortBy === id ? "#fff" : C.faint, border: `1px solid ${sortBy === id ? C.ink : C.kraftDark}` }}
          >
            {label}
          </button>
        ))}
        {hiddenCount > 0 && (
          <label className="flex items-center gap-1.5 ml-2 text-xs" style={{ color: C.faint, fontFamily: MONO }}>
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
            Show hidden ({hiddenCount})
          </label>
        )}
      </div>

      <div className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        {shown.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm" style={{ color: C.faint }}>No vendors to show.</div>
        ) : (
          shown.map((s) => {
            const open = openId === s.id;
            return (
              <div key={s.id} style={{ borderBottom: `1px solid ${C.kraft}`, opacity: s.hidden ? 0.55 : 1 }}>
                <div className="px-4 py-2.5 flex items-center gap-3">
                  <button onClick={() => update(s.id, { favorite: !s.favorite })} title={s.favorite ? "Unfavorite" : "Favorite"} className="shrink-0" style={{ color: s.favorite ? C.gold : C.kraftDark }}>
                    <Star size={16} fill={s.favorite ? C.gold : "none"} />
                  </button>
                  <button onClick={() => setOpenId(open ? null : s.id)} className="text-left flex-1 min-w-0">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span style={{ fontWeight: 700, fontSize: 14 }}>{s.name}</span>
                      {s.city && <span className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>{s.city}</span>}
                      {s.hidden && <span className="text-xs" style={{ color: C.warn, fontFamily: MONO }}>HIDDEN</span>}
                    </div>
                    <div className="text-xs mt-0.5" style={{ color: C.faint }}>
                      {[s.contact, s.phone].filter(Boolean).join(" · ") || "No contact info yet"}
                    </div>
                  </button>
                  <button onClick={() => update(s.id, { hidden: !s.hidden })} title={s.hidden ? "Unhide" : "Hide"} className="opacity-60 hover:opacity-100 shrink-0 text-xs px-2 py-1" style={{ fontFamily: MONO, border: `1px solid ${C.kraftDark}`, borderRadius: 3 }}>
                    {s.hidden ? "Unhide" : "Hide"}
                  </button>
                  <button onClick={() => remove(s.id)} className="opacity-40 hover:opacity-100 shrink-0"><Trash2 size={14} /></button>
                </div>

                {open && (
                  <div className="px-4 pb-4 space-y-2" style={{ background: C.paper }}>
                    <Field label="Company / Vendor name"><input style={inputStyle} value={s.name} onChange={(e) => update(s.id, { name: e.target.value })} /></Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Alternative name"><input style={inputStyle} value={s.altName || ""} onChange={(e) => update(s.id, { altName: e.target.value })} /></Field>
                      <Field label="Code"><input style={{ ...inputStyle, fontFamily: MONO }} value={s.code || ""} onChange={(e) => update(s.id, { code: e.target.value.toUpperCase() })} /></Field>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Contact"><input style={inputStyle} value={s.contact || ""} onChange={(e) => update(s.id, { contact: e.target.value })} /></Field>
                      <Field label="Phone"><input style={{ ...inputStyle, fontFamily: MONO }} value={s.phone || ""} onChange={(e) => update(s.id, { phone: e.target.value })} /></Field>
                    </div>
                    <Field label="Email"><input style={{ ...inputStyle, fontFamily: MONO, fontSize: 13 }} value={s.email || ""} onChange={(e) => update(s.id, { email: e.target.value })} /></Field>
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Address"><input style={inputStyle} value={s.address || ""} onChange={(e) => update(s.id, { address: e.target.value })} /></Field>
                      <Field label="City"><input style={inputStyle} value={s.city || ""} onChange={(e) => update(s.id, { city: e.target.value })} /></Field>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Account owner (our side)"><input style={inputStyle} value={s.accountOwner || ""} onChange={(e) => update(s.id, { accountOwner: e.target.value })} placeholder="e.g. Leo, Michael" /></Field>
                      <Field label="Pay method"><input style={inputStyle} value={s.payMethod || ""} onChange={(e) => update(s.id, { payMethod: e.target.value })} placeholder="Cash, Mail Check…" /></Field>
                    </div>
                    <Field label="Crews / notes on people"><input style={inputStyle} value={s.crews || ""} onChange={(e) => update(s.id, { crews: e.target.value })} /></Field>
                    <label className="flex items-center gap-2 mt-1">
                      <input type="checkbox" checked={!!s.has1099} onChange={(e) => update(s.id, { has1099: e.target.checked })} />
                      <span className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>1099 ON FILE</span>
                    </label>

                    {/* Vendor rates live in GNWS Office now. The floor app shows
                        no money at all, so they are edited there. */}
                    <Field label="General notes"><textarea style={{ ...inputStyle, minHeight: 70 }} value={s.notes || ""} onChange={(e) => update(s.id, { notes: e.target.value })} /></Field>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/* ---------------- QR Scanner (camera-based, in-app) ----------------
   Our printed labels encode plain text ("<unit id> <boardCount>bd"), not
   a URL — a version-1 QR code can't fit a real URL, and even if it
   could, a phone's native Camera app only makes a code tappable when
   it's a URL. So scanning happens INSIDE the app instead: this opens
   the camera in a live video feed and decodes frames with jsQR (a
   pure-JS decoder, so it works the same on iPhone Safari as anywhere
   else — no dependency on a browser's native barcode API). */

function QRScannerModal({ onClose, onDecoded }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let canceled = false;

    const stop = () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
    };

    const tick = () => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, imageData.width, imageData.height);
        if (code && code.data) {
          stop();
          onDecoded(code.data);
          return;
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (canceled) { stream.getTracks().forEach((t) => t.stop()); return; }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        tick();
      } catch (e) {
        setError("Couldn't access the camera. Check that you've allowed camera permission for this site, or use the manual fields below instead.");
      }
    })();

    return () => { canceled = true; stop(); };
  }, []);

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(0,0,0,0.85)" }}>
      <div className="rounded-sm p-4 w-full max-w-sm mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Scan unit label</div>
          <CloseBtn onClose={onClose} />
        </div>
        {error ? (
          <div className="text-sm" style={{ color: C.warn }}>{error}</div>
        ) : (
          <div className="rounded-sm overflow-hidden" style={{ background: "#000" }}>
            <video ref={videoRef} playsInline muted style={{ width: "100%", display: "block" }} />
          </div>
        )}
        <canvas ref={canvasRef} style={{ display: "none" }} />
        <p className="text-xs mt-2" style={{ color: C.faint }}>Point the camera at the QR code on the unit's printed label.</p>
      </div>
    </div>
  );
}

/* ---------------- Bill of Lading (printable, from a Work Order) ----------------
   Kept intentionally minimal per what's actually needed: pallet count,
   weight (1.5 lbs/SF, computed from the order's line items but editable
   in case what's actually loaded differs from what's on the order),
   load description, and the consignee's address. No freight-charge
   terms, NMFC codes, etc. — those weren't asked for. */

// Two brands the shop sells under — same address, different name and logo
// on the printed paperwork depending on the customer segment. Mirrors the
// same table in GNWS Office so a document looks identical from either app.
const BRANDS = {
  gnws: { label: "Good News Wood Salvation", name: "Good News Wood Salvation", logo: "/logos/gnws.png" },
  ethica: { label: "Ethica Wood", name: "Ethica Wood", logo: "/logos/ethica.png" },
};
const DEFAULT_BRAND = "gnws";
function brandFor(key) { return BRANDS[key] || BRANDS[DEFAULT_BRAND]; }

const SHIPPER = {
  name: "Good News Wood Salvation",
  address: "15775 Celestial Valley Road",
  cityStateZip: "North San Juan, CA 95960",
};

// Default boxes. A product says which box it packs into (boxProductId, a
// packing SKU) and how many boards a box holds; the box says its outside
// size. From those, an order line knows how many boxes it fills and what
// each one weighs, so the Shipping panel can start filled in instead of
// the crew working it out on every order.
const EMPTY_BOX_LBS = 2;
function boxDims(box) {
  const l = Number(box?.boxL), w = Number(box?.boxW), h = Number(box?.boxH);
  return l > 0 && w > 0 && h > 0 ? { length: l, width: w, height: h } : null;
}
function boxPlanFor(product, qtySF, products) {
  const sf = Number(qtySF) || 0;
  const box = product?.boxProductId ? products?.find((x) => x.id === product.boxProductId) : null;
  const dims = boxDims(box);
  if (!dims || !(sf > 0)) return null;
  // Without a boards-per-box count it can't split the line, so it's one box.
  const perBoxSF = unitReaches(product, "sf", "box") ? convertQty(product, 1, "box", "sf") : sf;
  const count = Math.max(1, Math.ceil(sf / perBoxSF - 1e-9));
  const lastSF = sf - (count - 1) * perBoxSF;
  const lbs = lbsPerSFFor(product);
  const empty = Number(box.boxLbs) > 0 ? Number(box.boxLbs) : EMPTY_BOX_LBS;
  return {
    box, dims, count,
    fullLbs: Math.ceil(perBoxSF * lbs + empty),
    lastLbs: Math.ceil(lastSF * lbs + empty),
  };
}
// The Shipping panel's starting boxes for a whole order: every line's
// boxes, with full ones and the partly filled last one kept apart since
// they weigh different amounts, and same-size, same-weight boxes merged.
function defaultParcelsFor(wo, products) {
  const groups = [];
  const add = (dims, weight, count, label) => {
    const hit = groups.find((g) => g.length === dims.length && g.width === dims.width && g.height === dims.height && g.weight === weight);
    if (hit) { hit.count += count; return; }
    groups.push({ ...dims, weight, count, label });
  };
  (wo?.lines || []).forEach((l) => {
    const product = products?.find((x) => x.id === l.productId);
    if (!product || isShelfStock(product) || isService(product)) return;
    const plan = boxPlanFor(product, l.qtySF, products);
    if (!plan) return;
    if (plan.count > 1) add(plan.dims, plan.fullLbs, plan.count - 1, plan.box.sku);
    add(plan.dims, plan.lastLbs, 1, plan.box.sku);
  });
  return groups;
}

/* ---------------- Drop ship ----------------
   A distributor (Rockin Wood, say) orders from us as the manufacturer and
   we ship straight to their customer. The order's customer stays the
   distributor, since they're who we bill. What changes is where it goes
   (shipTo), whose PO it answers to (customerPO), and whose name the end
   customer sees: the distributor's, never ours. The end customer bought
   from them, so the BOL, labels and packing slip all ship as them.
   GNWS Office carries the same fields and helpers, since it edits the
   same orders. */

const EMPTY_SHIP_TO = { name: "", company: "", address: "", address2: "", city: "", state: "", zip: "", country: "", phone: "" };


function DropShipPanel({ record, customer, onChange, disabled }) {
  const on = isDropShip(record);
  const blind = isBlindShip(record, customer);
  const canBlind = !isOneTimeCustomer(customer);
  const shipTo = { ...EMPTY_SHIP_TO, ...(record.shipTo || {}) };
  const setShipTo = (patch) => onChange({ shipTo: { ...shipTo, ...patch } });
  const distributor = customer?.company || "the customer";
  const noDistributorAddress = customer && !customer.address && !customer.city;
  const input = (key, placeholder) => (
    <input style={inputStyle} value={shipTo[key]} onChange={(e) => setShipTo({ [key]: e.target.value })} placeholder={placeholder} disabled={disabled} />
  );
  // Folded shut once there's an address: the header already shows where
  // it's going, so the full form only needs to open for edits.
  const hasAddress = shipToLines(shipTo).length > 0;
  const [open, setOpen] = useState(!hasAddress);
  const summary = [shipToName(shipTo) || shipTo.name, [shipTo.city, shipTo.state].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
  return (
    <div className="rounded-sm px-3 py-2 mb-3" style={{ background: on ? "#FBF6EC" : C.panel, border: `1px solid ${on ? C.gold : C.kraftDark}` }}>
      <div className="flex items-center gap-2 flex-wrap">
        <label className="flex items-center gap-2" style={{ fontWeight: 800, fontSize: 14, cursor: disabled ? "default" : "pointer" }}>
          <input type="checkbox" checked={on} disabled={disabled} onChange={(e) => { onChange({ dropShip: e.target.checked }); if (e.target.checked) setOpen(true); }} />
          <Truck size={15} style={{ color: on ? C.gold : C.faint }} /> {blind ? "Drop ship" : "Ship to"}
        </label>
        {on && !open ? (
          <button onClick={() => setOpen(true)} className="flex-1 text-left text-xs min-w-0 truncate" style={{ color: C.faint }}>
            {summary}{record.customerPO ? ` · PO # ${record.customerPO}` : ""} <span style={{ color: C.gold, fontWeight: 700 }}>Edit ▼</span>
          </button>
        ) : on ? (
          <button onClick={() => setOpen(false)} className="ml-auto text-xs" style={{ color: C.gold, fontWeight: 700 }}>Done ▲</button>
        ) : (
          <span style={{ fontSize: 12, color: C.faint }}>its own ship-to address, not {distributor}'s</span>
        )}
      </div>
      {on && open && (
        <div className="mt-3">
          <Field label="Customer PO / order #" w={240}>
            <input style={inputStyle} value={record.customerPO || ""} onChange={(e) => onChange({ customerPO: e.target.value })} placeholder={`${distributor}'s PO number`} disabled={disabled} />
          </Field>
          <div className="mt-3 mb-1" style={{ fontFamily: MONO, fontSize: 11, fontWeight: 800, letterSpacing: "0.06em", color: C.gold }}>SHIP TO</div>
          <div className="flex flex-wrap gap-3">
            <Field label="Name" w={240}>{input("name", "Who it's going to")}</Field>
            <Field label="Company (optional)" w={240}>{input("company", "")}</Field>
          </div>
          <Field label="Street address">{input("address", "")}</Field>
          <Field label="Apt, suite, etc. (optional)">{input("address2", "")}</Field>
          <div className="flex flex-wrap gap-3">
            <Field label="City" w={200}>{input("city", "")}</Field>
            <Field label="State" w={80}>{input("state", "")}</Field>
            <Field label="ZIP" w={120}>{input("zip", "")}</Field>
            <Field label="Country" w={140}>{input("country", "USA")}</Field>
            <Field label="Phone" w={160}>{input("phone", "")}</Field>
          </div>
          {canBlind && (
            <label className="mt-3 flex items-start gap-2 text-sm" style={{ cursor: disabled ? "default" : "pointer" }}>
              <input type="checkbox" className="mt-0.5" checked={blind} disabled={disabled} onChange={(e) => onChange({ blindShip: e.target.checked })} />
              <span><b>Blind ship (drop ship)</b>: the label, bill of lading and packing slip show {distributor} as the shipper, not us.</span>
            </label>
          )}
          <div className="mt-2 text-xs" style={{ color: C.faint, lineHeight: 1.5 }}>
            {!blind && "Ships under our name, straight to this address."}
            {blind && noDistributorAddress && (
              <span style={{ color: C.warn }}> {distributor} has no address on file, so the packing slip will show their name only. Add it to their contact to show it.</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// The boxed ship-to that goes on printed paperwork. `note` is the line
// under the address: a warning for the crew, or nothing for a customer.
function DropShipPrintBlock({ rec, note, blind = true, fontSize = 11 }) {
  const lines = shipToLines(rec.shipTo);
  return (
    <div style={{ border: "2px solid #000", padding: "5px 8px", marginBottom: 8, fontSize, lineHeight: 1.35, breakInside: "avoid", pageBreakInside: "avoid" }}>
      <div style={{ fontWeight: 900, letterSpacing: 0.5 }}>{blind ? "DROP SHIP TO" : "SHIP TO"}{rec.customerPO ? `  ·  PO # ${rec.customerPO}` : ""}</div>
      {lines.length ? lines.map((l, i) => <div key={i} style={i === 0 ? { fontWeight: 700 } : undefined}>{l}</div>) : <div>No ship-to address entered yet.</div>}
      {rec.shipTo?.phone && <div>{rec.shipTo.phone}</div>}
      {note && <div style={{ marginTop: 3, fontSize: fontSize - 1 }}>{note}</div>}
    </div>
  );
}

function DropShipTag({ wo, customer }) {
  const to = shipToName(wo.shipTo);
  if (!isBlindShip(wo, customer)) return null; // a plain ship-to isn't news on the board
  return (
    <div className="mt-1 flex items-center gap-1" style={{ fontFamily: MONO, fontSize: 10.5, fontWeight: 800, color: C.gold }}>
      <Truck size={11} /> DROP SHIP{to ? ` to ${to}` : ""}
    </div>
  );
}

/* ---------------- Blind packing slip ----------------
   Goes in the box on a drop ship. The end customer bought from the
   distributor, so this carries the distributor's name and PO number and
   nothing about who made it: no logo, no shop address, no prices, and no
   SKUs (those are our codes, not theirs). Crew line notes stay off too,
   since they're written for the shop floor. */
function PackingSlipPrintView({ wo, customer, products, onClose }) {
  useBackLayer(true, onClose);
  // Blind: the distributor is the seller. Otherwise (a website or walk-in
  // buyer) it's us, under the order's brand.
  const blind = isBlindShip(wo, customer);
  const ours = brandFor(wo.brand);
  const seller = blind ? customer : { company: ours.name, address: SHIPPER.address, cityLine: SHIPPER.cityStateZip };
  const sellerCity = seller?.cityLine || [seller?.city, seller?.state, seller?.zip].filter(Boolean).join(", ");
  // Boxes and other packing supplies are how it ships, not what they bought.
  const items = (wo.lines || []).filter((l) => !isShelfStock(products.find((p) => p.id === l.productId)));
  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{PRINT_CSS}</style>
      <div className="max-w-3xl mx-auto my-8 print-shell">
        <div className="flex justify-end gap-2 mb-3 no-print">
          <Btn kind="dark" onClick={() => window.print()}><Printer size={13} /> Print</Btn>
          <CloseBtn onClose={onClose} onDark />
        </div>
        <div className="print-sheet" style={{ background: "#fff", color: "#000", padding: "0.4in", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}>
          <div className="flex items-start justify-between" style={{ borderBottom: "3px solid #000", paddingBottom: 10, marginBottom: 16 }}>
            <div style={{ fontSize: 12, lineHeight: 1.45 }}>
              <div style={{ fontSize: 18, fontWeight: 900 }}>{seller?.company || ""}</div>
              {seller?.address && <div>{seller.address}</div>}
              {sellerCity && <div>{sellerCity}</div>}
              {seller?.phone && <div>{seller.phone}</div>}
              {seller?.email && <div>{seller.email}</div>}
            </div>
            <div style={{ textAlign: "right", fontSize: 12, lineHeight: 1.45 }}>
              <div style={{ fontSize: 24, fontWeight: 900 }}>PACKING SLIP</div>
              {wo.customerPO && <div><strong>PO #:</strong> {wo.customerPO}</div>}
              <div><strong>Date:</strong> {wo.shipDate || today()}</div>
            </div>
          </div>

          <div className="mb-5" style={{ fontSize: 13, lineHeight: 1.45 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#555" }}>SHIP TO</div>
            {shipToLines(wo.shipTo).map((l, i) => <div key={i} style={i === 0 ? { fontWeight: 700 } : undefined}>{l}</div>)}
            {wo.shipTo?.phone && <div>{wo.shipTo.phone}</div>}
          </div>

          <table className="w-full" style={{ borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ background: "#eee" }}>
                <th style={{ border: "1px solid #999", padding: 8, textAlign: "left" }}>Item</th>
                <th style={{ border: "1px solid #999", padding: 8, textAlign: "right", width: 160 }}>Quantity</th>
              </tr>
            </thead>
            <tbody>
              {items.map((l) => {
                const p = products.find((pr) => pr.id === l.productId);
                const unit = l.displayUnit || "sf";
                return (
                  <tr key={l.id}>
                    <td style={{ border: "1px solid #999", padding: 8 }}>{p ? p.name : (l.desc || "Item")}</td>
                    <td style={{ border: "1px solid #999", padding: 8, textAlign: "right" }}>{fmtConv(convertQty(p, l.qtySF, "sf", unit))} {unitLabel(unit)}</td>
                  </tr>
                );
              })}
              {!items.length && (
                <tr><td colSpan={2} style={{ border: "1px solid #999", padding: 10, textAlign: "center", color: "#888" }}>No items</td></tr>
              )}
            </tbody>
          </table>

          <div className="mt-6" style={{ fontSize: 12 }}>
            Questions about this order? Please contact {seller?.company || "the seller"}.
          </div>
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

/* ---------------- Printable Work Order (8.5x11) ----------------
   A paper traveler for the crew: each line shows only the process
   steps actually checked for that item (as blank boxes to mark off by
   hand — the on-screen checked state means "this step applies," not
   "already done"), plus the item's on-hand conversions (boards, boxes,
   pallets, SF… whatever units that SKU's conversion graph reaches) and
   any notes, so nobody has to flip back to the app on the floor. */

const PRINT_UNIT_ORDER = ["sf", "board", "plank", "box", "pallet", "gal", "qt"];
const fmtConv = (n) => nominal(n).toLocaleString("en-US", { maximumFractionDigits: 2 });

// Spec now lives per line item rather than per customer, so the printed
// sheet shows it next to the item the crew is actually working on.
// The color a finished SKU is painted in, if any. Kept on the product so
// nobody has to remember which Graphene Stone goes with which product.
const paintFor = (product, products) =>
  product?.paintProductId ? (products || []).find((x) => x.id === product.paintProductId) || null : null;

const specLine = (spec) => {
  if (!spec) return "";
  return [
    spec.minSize && `min ${spec.minSize}`,
    spec.maxSize && `max ${spec.maxSize}`,
    spec.paintTolerance,
    spec.knotTolerance,
    spec.notes,
  ].filter(Boolean).join(" · ");
};

function lineConversions(product, qtySF) {
  if (!product) return [{ unit: "sf", qty: Number(qtySF) || 0 }];
  const units = product.category === "paint"
    ? ["sf", "gal", "qt"]
    : isShelfStock(product) || isService(product)
    ? [product.unitLabel || "ea"]
    : (() => {
        const graph = buildUnitGraph(product);
        const visited = new Set(["sf"]);
        const queue = ["sf"];
        while (queue.length) {
          const node = queue.shift();
          const neighbors = graph[node] || {};
          for (const next in neighbors) {
            if (!visited.has(next)) { visited.add(next); queue.push(next); }
          }
        }
        return Array.from(visited);
      })();
  const ordered = [...PRINT_UNIT_ORDER.filter((u) => units.includes(u)), ...units.filter((u) => !PRINT_UNIT_ORDER.includes(u))];
  return ordered.map((u) => ({ unit: u, qty: convertQty(product, qtySF, "sf", u) }));
}

function WorkOrderPrintView({ wo, customer, products, onClose }) {
  useBackLayer(true, onClose);
  const brand = brandFor(wo.brand);
  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{PRINT_CSS}</style>
      <div className="max-w-4xl mx-auto my-8 print-shell">
        <div className="flex justify-end gap-2 mb-3 no-print">
          <Btn kind="dark" onClick={() => window.print()}><Printer size={13} /> Print</Btn>
          <CloseBtn onClose={onClose} onDark />
        </div>

        <div id="wo-print-root" className="print-sheet" style={{ background: "#fff", color: "#000", padding: "0.4in", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}>
          <div className="flex items-center justify-between" style={{ borderBottom: "2px solid #000", paddingBottom: 6, marginBottom: 10 }}>
            <div className="flex items-center" style={{ gap: 10 }}>
              <img
                src={brand.logo} alt=""
                style={{ height: 40, width: 40, objectFit: "contain" }}
                onError={(e) => { e.currentTarget.style.display = "none"; }}
              />
              <div>
                <div style={{ fontSize: 19, fontWeight: 900, lineHeight: 1.1 }}>WORK ORDER</div>
                <div style={{ fontSize: 10, marginTop: 2, lineHeight: 1.35 }}>
                  <div style={{ fontWeight: 700 }}>{brand.name}</div>
                  <div>{SHIPPER.address}</div>
                  <div>{SHIPPER.cityStateZip}</div>
                </div>
              </div>
            </div>
            <div style={{ textAlign: "right", fontSize: 10, lineHeight: 1.45 }}>
              <div><strong>WO #:</strong> {wo.number}</div>
              <div><strong>Date:</strong> {wo.date}</div>
              {wo.readyByDate && <div><strong>Ready by:</strong> {wo.readyByDate}</div>}
              {wo.shipDate && <div><strong>Ship date:</strong> {wo.shipDate}</div>}
              {wo.shipVia && <div><strong>Ship via:</strong> {wo.shipVia}</div>}
            </div>
          </div>

          <div style={{ marginBottom: 8, fontSize: 11, lineHeight: 1.35 }}>
            <div style={{ fontSize: 9, fontWeight: 700, color: "#555", letterSpacing: 0.5 }}>CUSTOMER</div>
            <div style={{ fontWeight: 700, fontSize: 12 }}>{customer?.company || "No customer assigned"}</div>
            {customer?.address && <div>{customer.address}</div>}
            {(customer?.city || customer?.state) && <div>{[customer?.city, customer?.state, customer?.zip].filter(Boolean).join(", ")}</div>}
          </div>

          {isDropShip(wo) && (
            <DropShipPrintBlock rec={wo} blind={isBlindShip(wo, customer)} note={isBlindShip(wo, customer) ? `Blind ship as ${customer?.company || "the customer"}. Do not ship to ${customer?.company || "the customer"}.` : ""} />
          )}

          {wo.notes && (
            <div style={{ marginBottom: 8, fontSize: 11 }}>
              <strong>Notes:</strong> {wo.notes}
            </div>
          )}

          {(!wo.lines || wo.lines.length === 0) && (
            <div style={{ border: "1px solid #999", padding: 10, textAlign: "center", color: "#888" }}>No line items</div>
          )}

          {(wo.lines || []).map((line) => {
            const p = products.find((pr) => pr.id === line.productId);
            const checkedSteps = PROCESS_STEPS.filter((s) => line.steps && line.steps[s.id]);
            const conversions = lineConversions(p, line.qtySF);
            return (
              <div key={line.id} style={{ border: "1px solid #999", padding: "5px 7px", marginBottom: 5, breakInside: "avoid", pageBreakInside: "avoid" }}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    {p && <div style={{ fontFamily: "monospace", fontWeight: 800, fontSize: 12, lineHeight: 1.2 }}>{p.sku}</div>}
                    <div style={{ fontSize: 11, fontWeight: p ? 400 : 700, lineHeight: 1.25 }}>{p ? p.name : (line.desc || "Item")}</div>
                  </div>
                  <div style={{ textAlign: "right", fontSize: 10, whiteSpace: "nowrap" }}>
                    {countsByPiece(p) ? pieceText(p, line.qtySF) : conversions.map((c) => `${fmtConv(c.qty)} ${unitLabel(c.unit)}`).join(" · ")}
                  </div>
                </div>

                {(line.note || p?.otherNotes || specLine(line.spec) || paintFor(p, products)) && (
                  <div style={{ marginTop: 3, fontSize: 10, color: "#333", lineHeight: 1.35 }}>
                    {line.note && <div><strong>Order note:</strong> {line.note}</div>}
                    {p?.otherNotes && <div><strong>Item note:</strong> {p.otherNotes}</div>}
                    {paintFor(p, products) && (
                      <div><strong>Paint:</strong> {paintFor(p, products).sku} — {paintFor(p, products).name}</div>
                    )}
                    {specLine(line.spec) && (
                      <div style={{ marginTop: 2, padding: "2px 5px", border: "1px solid #999", background: "#f4f4f4" }}>
                        <strong>Spec:</strong> {specLine(line.spec)}
                      </div>
                    )}
                  </div>
                )}

                {checkedSteps.length > 0 && (
                  <div className="flex flex-wrap" style={{ gap: "3px 10px", marginTop: 4 }}>
                    {checkedSteps.map((s) => (
                      <div key={s.id} className="flex items-center" style={{ gap: 4 }}>
                        <span style={{ width: 11, height: 11, border: "1.25px solid #000", display: "inline-block" }} />
                        <span style={{ fontSize: 10 }}>{s.label}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

// Purchasing's truck setting (pounds per board foot and so on), read once
// and shared by every screen that needs it.
let truckSettingCache = null;
function useTruckSetting() {
  const [truck, setTruck] = useState(truckSettingCache);
  useEffect(() => {
    if (truckSettingCache) return;
    window.storage.setting?.("truck").then((v) => { if (v) { truckSettingCache = v; setTruck(v); } }).catch(() => {});
  }, []);
  return truck;
}

function BOLModal({ wo, customer, products, onSave, onClose }) {
  useBackLayer(true, onClose);
  // What's on the load comes from the units built on the order (the truck
  // at the top of it), or the plan for lines with none built yet. That's
  // the same list the driver's page shows. Weight is board feet times the
  // truck's pounds per board foot (Purchasing's setting, pallet included).
  // A pallet count or weight typed here stays with the work order, so the
  // BOL reprints the same instead of going back to the estimate.
  const saved = wo.bol || {};
  const truck = useTruckSetting();
  const load = deliveryLoad({ ...wo, bol: null }, products, truck);
  const woodLbs = load.estWeight || 0;
  const [pallets, setPallets] = useState(saved.pallets ? String(saved.pallets) : (load.units > 0 ? String(load.units) : ""));
  const estWeight = () => (woodLbs ? String(woodLbs) : "");
  const [weight, setWeight] = useState(saved.weight ? String(saved.weight) : estWeight());
  // The truck setting arrives a moment after the form opens.
  useEffect(() => { if (!saved.weight) setWeight(estWeight()); }, [woodLbs]);
  // A typed total no longer matches the line by line estimate, so the
  // lines then go without a weight of their own.
  const lineWeights = !saved.weight || Number(saved.weight) === woodLbs;
  const typedPallets = saved.pallets && Number(saved.pallets) !== load.units;
  const nf = (n) => Number(n).toLocaleString();
  const [date, setDate] = useState(today());
  const [carrier, setCarrier] = useState(wo.shipVia || "");
  const bolNumber = `BOL-${wo.number}`;
  const drop = isBlindShip(wo, customer);
  // Blind ship: the driver still picks up here, so the street address
  // stays ours. Only the name changes, to the distributor's.
  const shipFromName = drop ? (customer?.company || SHIPPER.name) : SHIPPER.name;

  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{PRINT_CSS}</style>
      <div className="max-w-2xl mx-auto my-8 print-shell">
        <div className="flex justify-end gap-2 mb-3 no-print">
          <Field label="Pallets" w={90}><input type="number" style={inputStyle} value={pallets} onChange={(e) => {
            const v = e.target.value;
            setPallets(v);
            // Weight follows the pallet count until someone sets it by hand.
            const w = saved.weight ? weight : estWeight(Number(v) || 0);
            if (!saved.weight) setWeight(w);
            onSave?.({ pallets: v });
          }} /></Field>
          <Field label="Weight (lbs)" w={110}><input type="number" style={inputStyle} value={weight} onChange={(e) => { setWeight(e.target.value); onSave?.({ weight: e.target.value }); }} /></Field>
          <Field label="Carrier / ship via" w={160}><input style={inputStyle} value={carrier} onChange={(e) => setCarrier(e.target.value)} /></Field>
          <Field label="Date" w={140}><input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <div className="flex items-end gap-2">
            <Btn kind="dark" onClick={() => window.print()}><Printer size={13} /> Print</Btn>
            <CloseBtn onClose={onClose} onDark />
          </div>
        </div>

        <div id="bol-root" className="print-sheet" style={{ background: "#fff", color: "#000", padding: "0.4in", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}>
          <div className="flex items-center justify-between" style={{ borderBottom: "3px solid #000", paddingBottom: 10, marginBottom: 16 }}>
            <div style={{ fontSize: 24, fontWeight: 900 }}>BILL OF LADING</div>
            <div style={{ textAlign: "right", fontSize: 12 }}>
              <div><strong>BOL #:</strong> {bolNumber}</div>
              <div><strong>Date:</strong> {date}</div>
              {drop && wo.customerPO && <div><strong>PO #:</strong> {wo.customerPO}</div>}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-6 mb-6">
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 4 }}>SHIP FROM</div>
              <div style={{ fontWeight: 700 }}>{shipFromName}</div>
              <div>{SHIPPER.address}</div>
              <div>{SHIPPER.cityStateZip}</div>
            </div>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 4 }}>CONSIGNEE (SHIP TO)</div>
              {drop ? (
                <>
                  {shipToLines(wo.shipTo).map((l, i) => <div key={i} style={i === 0 ? { fontWeight: 700 } : undefined}>{l}</div>)}
                  {wo.shipTo?.phone && <div>{wo.shipTo.phone}</div>}
                </>
              ) : (
                <>
                  <div style={{ fontWeight: 700 }}>{customer?.company || "—"}</div>
                  {customer?.address && <div>{customer.address}</div>}
                  <div>{[customer?.city, customer?.state, customer?.zip].filter(Boolean).join(", ")}</div>
                  {customer?.country && customer.country !== "USA" ? <div>{customer.country}</div> : null}
                </>
              )}
            </div>
          </div>

          <div className="mb-6">
            <div style={{ fontSize: 11, fontWeight: 700, color: "#555", marginBottom: 4 }}>CARRIER</div>
            <div>{carrier || "—"}</div>
          </div>

          <table className="w-full" style={{ borderCollapse: "collapse", marginBottom: 24 }}>
            <thead>
              <tr style={{ background: "#eee" }}>
                <th style={{ border: "1px solid #999", padding: 8, textAlign: "left" }}>Pallets</th>
                <th style={{ border: "1px solid #999", padding: 8, textAlign: "left" }}>Description of Goods</th>
                <th style={{ border: "1px solid #999", padding: 8, textAlign: "right" }}>Weight (lbs)</th>
              </tr>
            </thead>
            <tbody>
              {load.lines.length ? load.lines.map((l) => (
                <tr key={l.id}>
                  <td style={{ border: "1px solid #999", padding: 8 }}>{typedPallets ? "" : l.units || "—"}</td>
                  <td style={{ border: "1px solid #999", padding: 8 }}>
                    {[l.sku, l.name].filter(Boolean).join(" · ")}
                    <div style={{ fontSize: 11, color: "#555" }}>
                      {nf(l.boards)} boards{l.short ? `, ${l.short} short unit${l.short === 1 ? "" : "s"}` : ""}
                    </div>
                  </td>
                  <td style={{ border: "1px solid #999", padding: 8, textAlign: "right" }}>{lineWeights && l.lbs ? nf(l.lbs) : ""}</td>
                </tr>
              )) : (
                <tr>
                  <td style={{ border: "1px solid #999", padding: 8 }}>{pallets || "—"}</td>
                  <td style={{ border: "1px solid #999", padding: 8 }}>Wood</td>
                  <td style={{ border: "1px solid #999", padding: 8, textAlign: "right" }}>{weight || "—"}</td>
                </tr>
              )}
              <tr>
                <td style={{ border: "1px solid #999", padding: 8, fontWeight: 700 }}>{pallets || "—"}</td>
                <td style={{ border: "1px solid #999", padding: 8, textAlign: "right", fontWeight: 700 }}>Total{load.boards ? ` (${nf(load.boards)} boards)` : ""}</td>
                <td style={{ border: "1px solid #999", padding: 8, textAlign: "right", fontWeight: 700 }}>{weight ? nf(weight) : "—"} lbs</td>
              </tr>
            </tbody>
          </table>

          <div className="grid grid-cols-3 gap-6" style={{ marginTop: 48 }}>
            <div>
              <div style={{ borderTop: "1px solid #000", paddingTop: 4 }}>Shipper Signature</div>
              <div style={{ marginTop: 24, borderTop: "1px solid #000", paddingTop: 4 }}>Date</div>
            </div>
            <div>
              <div style={{ borderTop: "1px solid #000", paddingTop: 4 }}>Driver Signature</div>
              <div style={{ marginTop: 24, borderTop: "1px solid #000", paddingTop: 4 }}>Date</div>
            </div>
            <div>
              <div style={{ borderTop: "1px solid #000", paddingTop: 4 }}>Consignee Signature</div>
              <div style={{ marginTop: 24, borderTop: "1px solid #000", paddingTop: 4 }}>Date</div>
            </div>
          </div>
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

/* ---------------- Finished pallet labels (from a Work Order) ----------------
   These are the outbound labels — distinct from the inbound raw-unit
   labels in Receiving. Prioritizes legibility over density: no QR code
   here, just large text, since the ask was specifically to make the
   customer name, size, and ship date very clearly readable at a glance.
   Always 4"x1" for the Rollo printer — that's the only format offered
   here, on purpose. */

/* ---------------- Labels as a PDF ----------------
   Android's print framework ignores a web page's @page size — it only
   offers the media sizes the printer driver advertises, which is why the
   phone kept showing 4x6 no matter what the CSS said. A PDF carries its
   own page geometry, so 4in x 1in pages come out at 4in x 1in wherever
   they are opened: the Rollo app, Android's own PDF print, or Preview.

   One label per page, drawn to match what's on screen. */
const LABEL_W = 4, LABEL_H = 1, LABEL_PAD = 0.07;

function newLabelPdf() {
  return new jsPDF({ unit: "in", orientation: "landscape", format: [LABEL_W, LABEL_H] });
}

// The QR is drawn as one filled square per dark module — same matrix the
// on-screen SVG uses, so a scan of the paper matches a scan of the screen.
function drawQr(pdf, value, x, y, size) {
  let matrix, modules;
  try { const enc = QR.encode(String(value || "")); matrix = enc.matrix; modules = enc.size; }
  catch (e) { return; }
  const cell = size / modules;
  pdf.setFillColor(0, 0, 0);
  for (let r = 0; r < modules; r++) {
    for (let c = 0; c < modules; c++) {
      if (matrix[r][c]) pdf.rect(x + c * cell, y + r * cell, cell * 1.02, cell * 1.02, "F");
    }
  }
}

function receivedLabelsPdf(units, supplierFor) {
  const pdf = newLabelPdf();
  units.forEach((unit, i) => {
    if (i > 0) pdf.addPage([LABEL_W, LABEL_H], "landscape");
    const supplier = supplierFor ? supplierFor(unit.poId) : null;
    const qr = LABEL_H - LABEL_PAD * 2;
    drawQr(pdf, `${unit.id} ${unit.boardCount}bd`, LABEL_W - LABEL_PAD - qr, LABEL_PAD, qr);
    let y = LABEL_PAD + 0.16;
    pdf.setFont("courier", "bold"); pdf.setFontSize(15);
    pdf.text(String(unit.sizeLabel || ""), LABEL_PAD, y);
    pdf.setFont("courier", "normal"); pdf.setFontSize(9);
    y += 0.15; pdf.text(String(unit.receivedDate || ""), LABEL_PAD, y);
    if (supplier?.name) { y += 0.13; pdf.text(String(supplier.name).slice(0, 30), LABEL_PAD, y); }
    y += 0.13; pdf.setFontSize(8);
    pdf.text(`${num(unit.boardCount)} bd · ${unit.id}`, LABEL_PAD, y);
  });
  return pdf;
}

function finishedLabelsPdf(labels) {
  const pdf = newLabelPdf();
  labels.forEach((l, i) => {
    if (i > 0) pdf.addPage([LABEL_W, LABEL_H], "landscape");
    let y = LABEL_PAD + 0.18;
    pdf.setFont("helvetica", "bold"); pdf.setFontSize(14);
    pdf.text(String(l.customer || "").slice(0, 34), LABEL_PAD, y);
    y += 0.22; pdf.setFontSize(13);
    pdf.text(String(l.size || ""), LABEL_PAD, y);
    y += 0.2; pdf.setFont("helvetica", "normal"); pdf.setFontSize(9);
    pdf.text(`${l.seq} of ${l.seqTotal}`, LABEL_PAD, y);
    pdf.text(`Ship: ${l.shipDate || ""}`, LABEL_W - LABEL_PAD, y, { align: "right" });
  });
  return pdf;
}

function PalletLabelModal({ wo, customer, products, onClose, onGenerate }) {
  useBackLayer(true, onClose);
  const lineDesc = (l) => {
    const p = products.find((pr) => pr.id === l.productId);
    return p ? p.sku : (l.desc || "Item");
  };
  const blankRow = () => ({ key: uid(), size: "", pallets: "" });
  const [shipDate, setShipDate] = useState(wo.shipDate || today());
  const [rows, setRows] = useState(
    (wo.lines && wo.lines.length > 0)
      ? wo.lines.map((l) => ({ key: uid(), size: lineDesc(l), pallets: "" }))
      : [blankRow()]
  );
  const updateRow = (key, patch) => setRows(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const removeRow = (key) => setRows(rows.length > 1 ? rows.filter((r) => r.key !== key) : rows);

  const totalLabels = rows.reduce((sum, r) => sum + Math.max(0, Math.floor(Number(r.pallets) || 0)), 0);

  const generate = () => {
    const labels = [];
    rows.forEach((r) => {
      const count = Math.max(0, Math.floor(Number(r.pallets) || 0));
      for (let i = 0; i < count; i++) {
        // A drop ship's pallet is addressed to the end customer, not to
        // the distributor we bill.
        const to = (isDropShip(wo) && shipToName(wo.shipTo)) || customer?.company || "—";
        labels.push({ key: uid(), customer: to, size: r.size || "—", shipDate, seq: i + 1, seqTotal: count });
      }
    });
    onGenerate(labels);
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Print pallet labels</div>
          <CloseBtn onClose={onClose} />
        </div>
        <div className="text-sm mb-3" style={{ color: C.faint }}>4"×1" Rollo labels — customer, size, and ship date, big and legible.</div>
        <Field label="Ship date"><input type="date" style={inputStyle} value={shipDate} onChange={(e) => setShipDate(e.target.value)} /></Field>
        <div className="mt-3 space-y-2">
          {rows.map((r) => (
            <div key={r.key} className="flex items-end gap-2">
              <Field label="Size / description" w={200}><input style={inputStyle} value={r.size} onChange={(e) => updateRow(r.key, { size: e.target.value })} /></Field>
              <Field label="Pallets" w={80}><input type="number" style={inputStyle} value={r.pallets} onChange={(e) => updateRow(r.key, { pallets: e.target.value })} /></Field>
              <button onClick={() => removeRow(r.key)} disabled={rows.length === 1} className="opacity-40 hover:opacity-100 disabled:opacity-15 mb-2"><Trash2 size={16} /></button>
            </div>
          ))}
        </div>
        <Btn onClick={() => setRows([...rows, blankRow()])}><Plus size={14} /> Add another size</Btn>
        <div className="mt-3 pt-3 flex items-center justify-between" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="text-sm" style={{ color: C.faint }}>{totalLabels} label{totalLabels === 1 ? "" : "s"}</div>
          <Btn kind="primary" onClick={generate} disabled={totalLabels === 0}><Printer size={16} /> Generate & print</Btn>
        </div>
      </div>
    </div>
  );
}

function FinishedLabelPrintView({ labels, onClose, onSavePdf }) {
  useBackLayer(true, onClose);
  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{LABEL_PRINT_CSS}</style>
      <div className="max-w-md mx-auto my-8 print-shell">
        <div className="flex justify-end gap-2 mb-3 no-print">
          <Btn kind="dark" onClick={() => window.print()}><Printer size={13} /> Print all {labels.length} labels</Btn>
          <Btn kind="primary" onClick={() => { onSavePdf?.(); finishedLabelsPdf(labels).save(`pallet-labels-${today()}.pdf`); }}>
            <FileText size={13} /> Save as 4x1 PDF
          </Btn>
          <CloseBtn onClose={onClose} onDark />
        </div>
        <div id="flabels-root">
          {labels.map((l) => (
            <div
              key={l.key}
              className="flabel-page"
              style={{
                width: "4in", height: "1in", background: "#fff", color: "#000",
                display: "flex", flexDirection: "column", justifyContent: "center",
                padding: "0.1in 0.18in", boxSizing: "border-box", border: "1px solid #ccc",
                fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif", marginBottom: 8,
              }}
            >
              <div style={{ fontSize: 21, fontWeight: 900, lineHeight: 1.1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{l.customer}</div>
              <div className="flex items-baseline justify-between" style={{ marginTop: 3 }}>
                <span style={{ fontSize: 17, fontWeight: 700 }}>{l.size}</span>
                {l.seqTotal > 1 && <span style={{ fontSize: 13, fontWeight: 700, color: "#555" }}>{l.seq} of {l.seqTotal}</span>}
              </div>
              <div style={{ fontSize: 13, marginTop: 3 }}>Ship: {l.shipDate}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

function LabelPrintView({ units, supplierFor, onClose }) {
  return (
    <PrintPortal>
    <div className="fixed inset-0 z-50 overflow-auto print-overlay" style={{ background: "rgba(34,29,25,0.6)" }}>
      <style>{LABEL_PRINT_CSS}</style>
      <div className="max-w-md mx-auto my-8 print-shell">
        <div className="flex justify-end gap-2 mb-3 no-print">
          <Btn kind="dark" onClick={() => window.print()}>
            <Printer size={13} /> {units.length > 1 ? `Print all ${units.length} labels` : "Print label"}
          </Btn>
          <Btn kind="primary" onClick={() => receivedLabelsPdf(units, supplierFor).save(`labels-${today()}.pdf`)}>
            <FileText size={13} /> Save as 4x1 PDF
          </Btn>
          <CloseBtn onClose={onClose} onDark />
        </div>
        <div id="labels-root">
          {units.map((unit) => {
            const supplier = supplierFor(unit.poId);
            return (
              <div
                key={unit.id}
                className="label-page"
                style={{
                  width: "4in", height: "1in", background: "#fff", color: "#000",
                  display: "flex", alignItems: "center", padding: "0.06in 0.1in",
                  boxSizing: "border-box", border: "1px solid #ccc", fontFamily: MONO,
                  marginBottom: 8,
                }}
              >
                <div style={{ flex: 1, minWidth: 0, lineHeight: 1.25 }}>
                  <div style={{ fontSize: 15, fontWeight: 800 }}>{unit.sizeLabel}</div>
                  <div style={{ fontSize: 10 }}>{unit.receivedDate}</div>
                  {supplier?.name ? <div style={{ fontSize: 9, color: "#333" }}>{supplier.name}</div> : null}
                  <div style={{ fontSize: 8, color: "#555" }}>{unit.boardCount} bd · {unit.id}</div>
                </div>
                <div style={{ flexShrink: 0 }}>
                  <QRCode value={`${unit.id} ${unit.boardCount}bd`} size={70} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
    </PrintPortal>
  );
}

/* ---------------- New Purchase Order (replaces the old standalone
   "Receive units" form) ----------------
   A PO now captures the full picture in one dialogue: vendor, what was
   bought (one line per size, each generating its own physical units),
   what it cost, how it got here, and payment status. Submitting it
   creates the PO record, the physical received units, AND bumps the
   matching raw-size product's on-hand board count — that last part used
   to be a manual, disconnected step. */

/* Vendor pricing lookup for purchase orders.

   Vendors quote by board size (165/166/185/186), and separately for
   painted stock — painted is a REPLACEMENT price, not an add-on; it runs
   cheaper than clean because it's less desirable. So a line is priced at
   either the size price or the painted price, never the sum.

   A SKU's size is its leading three digits (185RAW, 185N, 185P are all
   "185"), which is how the vendor sheet is organized. */
/* The one ordering used by every SKU list and picker in the app:
   favorites first, then everything else, each block alphabetized by SKU.
   Numeric-aware so 5 sorts before 48, and 165 before 1650. */
const bySkuFavoritesFirst = (a, b) => {
  const fav = Number(!!b.favorite) - Number(!!a.favorite);
  if (fav !== 0) return fav;
  return String(a.sku || "").localeCompare(String(b.sku || ""), undefined, { numeric: true, sensitivity: "base" });
};

const skuSizeKey = (sku) => (/^(\d{3})/.exec(skuKey(sku)) || [])[1] || null;

/* Product families. Every paint color and finish is its own SKU, because
   each one is counted on its own shelf, but scrolling past nine S3S colors
   and four 185s to find one item was miserable. So pickers show one row
   per family ("5/16 x 5 x 45 S3S", "1x8x5 Redwood") and a second box for
   the finish. Nothing about the SKUs changes; this is only how they're
   listed. A family comes from the SKU itself: 185N/185P/185RAW share
   "185", S3S-545-NAT and S3S-545-BLK share "S3S-545", and the paint
   colors share "GS". A product can also name its family outright. */
const FAMILY_GROUPS = [["wood", "Raw and sorted boards"], ["milled", "Milled"], ["paint", "Paint"], ["packing", "Packaging"], ["supplies", "Shop supplies"], ["gear", "Safety gear"], ["blades", "Saw blades"], ["onetime", "One-time purchases"], ["service", "Services"]];
function familyKeyOf(p) {
  if (p.family) return `f:${p.family}`;
  const sku = skuKey(p.sku);
  const board = /^(\d{3,4})(N|P|RAW|OG)$/i.exec(sku);
  if (board) return `b:${board[1]}`;
  const coded = /^(.+)-([A-Z]{2,10})$/i.exec(sku);
  // Only when the front part is a real product code (it has a size in it),
  // or it's paint: MILL-STOCK and TNG-RWD-CUSTOM stay on their own.
  if (coded && (/\d/.test(coded[1]) || p.category === "paint")) return `c:${coded[1].toUpperCase()}`;
  return `s:${p.id}`;
}
const trimSep = (s) => String(s || "").replace(/[\s,\-—–:]+$/, "").trim();
function productFamilies(products) {
  const byKey = new Map();
  products.forEach((p) => {
    const key = familyKeyOf(p);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  });
  return [...byKey.entries()].map(([key, members]) => {
    members.sort(bySkuFavoritesFirst);
    const names = members.map((m) => String(m.name || m.sku));
    let label = names[0];
    if (members.length > 1) {
      // The words every member's name starts with ("5/16 x 5 x 45" - S3S"),
      // or the shortest name minus its last word when they share too little.
      const split = names.map((n) => n.split(" "));
      let i = 0;
      while (split.every((w) => w[i] !== undefined && w[i] === split[0][i])) i++;
      label = trimSep(split[0].slice(0, i).join(" "));
      if (i < 2) label = p0Label(members.slice().sort((a, b) => String(a.name || a.sku).length - String(b.name || b.sku).length)[0]);
    }
    const finishOf = (m) => {
      const n = String(m.name || m.sku);
      const rest = members.length > 1 && n.startsWith(label) ? n.slice(label.length).replace(/^[\s,\-—–:]+/, "").trim() : "";
      return rest || n;
    };
    const skuRoot = members.length > 1 && (key.startsWith("b:") || key.startsWith("c:")) ? key.slice(2) : members[0].sku;
    return {
      key, members, label, skuRoot,
      category: members[0].category || "wood",
      favorite: members.some((m) => m.favorite),
      finishes: members.map((m) => ({ product: m, label: finishOf(m) })),
    };
  }).sort((a, b) => bySkuFavoritesFirst({ sku: a.skuRoot, favorite: a.favorite }, { sku: b.skuRoot, favorite: b.favorite }));
}
// Some older items saved "archived" as the text "false", which still means live.
const isArchivedProduct = (p) => p?.archived === true || p?.archived === "true";
const p0Label = (p) => trimSep(String(p.name || p.sku).split(" ").slice(0, -1).join(" ")) || p.sku;

/* The picker itself: family first, then finish when there's more than one.
   Picking a family with a single SKU picks it outright. `extra` adds
   options at the top (like "Custom / describe below") that pass straight
   through to onChange. */
function ProductPicker({ products, value, onChange, placeholder = "Pick a product", extra = [], showStock = false, style, onCreateNew, onCreateProduct }) {
  const families = useMemo(() => productFamilies(products), [products]);
  const current = products.find((p) => p.id === value) || null;
  const currentFamily = current ? families.find((f) => f.members.some((m) => m.id === current.id)) : null;
  // A family picked but no finish yet. Cleared whenever the value changes
  // from outside, so the boxes always show what's actually saved.
  const [pending, setPending] = useState(null);
  useEffect(() => { setPending(null); }, [value]);
  const family = pending ? families.find((f) => f.key === pending) : currentFamily;
  const stock = (p) => (showStock ? ` (${num(p.onHand)} on hand)` : "");

  const pickFamily = (key) => {
    if (key === "__new__") return onCreateNew?.();
    if (!key.startsWith("fam:")) { setPending(null); return onChange(key); }
    const f = families.find((x) => x.key === key.slice(4));
    if (!f) return;
    if (f.members.length === 1) { setPending(null); return onChange(f.members[0].id); }
    setPending(f.key);
  };

  const famValue = family ? `fam:${family.key}` : (extra.some(([v]) => v === value) ? value : "");
  return (
    <div className="flex gap-2 flex-wrap" style={style}>
      <select style={{ ...inputStyle, flex: "2 1 200px", fontWeight: 700 }} value={famValue} onChange={(e) => pickFamily(e.target.value)}>
        {!extra.some(([v]) => v === "") && <option value="">{placeholder}</option>}
        {extra.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        {FAMILY_GROUPS.map(([cat, groupLabel]) => {
          const list = families.filter((f) => (FAMILY_GROUPS.some(([c]) => c === f.category) ? f.category : "wood") === cat);
          if (!list.length) return null;
          return (
            <optgroup key={cat} label={groupLabel}>
              {list.map((f) => (
                <option key={f.key} value={`fam:${f.key}`}>
                  {f.favorite ? "★ " : ""}{f.skuRoot}{f.label && f.label !== f.skuRoot ? ` · ${f.label}` : ""}
                  {f.members.length > 1 ? "" : stock(f.members[0])}
                </option>
              ))}
            </optgroup>
          );
        })}
        {onCreateNew && <option value="__new__">+ Create new SKU…</option>}
      </select>
      {family && family.members.length > 1 && (
        <select
          style={{ ...inputStyle, flex: "1 1 140px", fontWeight: 700, borderColor: pending ? C.redwood : C.kraftDark }}
          value={pending ? "" : current?.id || ""}
          onChange={(e) => { if (e.target.value) { setPending(null); onChange(e.target.value); } }}
        >
          {pending && <option value="">Pick the finish</option>}
          {family.finishes.map(({ product: m, label }) => (
            <option key={m.id} value={m.id}>{m.favorite ? "★ " : ""}{label} · {m.sku}{stock(m)}</option>
          ))}
        </select>
      )}
      {onCreateProduct && sizedSku(current?.sku || family?.members[0]?.sku) && (
        <SizeVariantMaker base={current || family.members[0]} products={products} onCreate={onCreateProduct} onPick={(id, made) => { setPending(null); onChange(id, made); }} />
      )}
    </div>
  );
}

/* A new length, width or finish of a sized SKU, made right where it's
   needed. End trim gets cut to whatever the job calls for (848, 856,
   866...), so instead of setting each one up in Inventory first, the crew
   types the size and finish and gets CHP-856-BRS, built from the SKU it
   came from: same category, steps, box and pallet counts, with the
   square feet worked out from the new size. If that SKU already exists,
   it's just picked. */
// The front part can carry the species code: RW-TNG-548-NAT makes RW-TNG-556-NAT.
const sizedSku = (sku) => /^((?:[A-Z]{2}-)?[A-Z0-9]+)-(\d{1,2})(\d{2})-([A-Z]{2,4})$/i.exec(String(sku || "").trim());
const FINISH_NAMES = { NAT: "Natural", BRS: "Brushed", BLK: "Black", WHT: "White", GRY: "Gray", TAN: "Tan", RED: "Red", BLU: "Blue", UMB: "Burnt Umber", PNT: "Painted" };
function SizeVariantMaker({ base, products, onCreate, onPick }) {
  const m = sizedSku(base.sku);
  const [open, setOpen] = useState(false);
  const [w, setW] = useState(m ? m[2] : "");
  const [l, setL] = useState(m ? m[3] : "");
  const [fin, setFin] = useState(m ? m[4].toUpperCase() : "NAT");
  if (!m) return null;
  const prefix = m[1].toUpperCase();
  const okSize = /^\d{1,2}$/.test(w) && /^\d{2}$/.test(l);
  const sku = okSize && /^[A-Z]{2,4}$/.test(fin) ? `${prefix}-${w}${l}-${fin}` : "";
  const existing = sku ? products.find((p) => sameSku(p.sku, sku)) : null;
  const make = () => {
    if (!sku) return;
    if (existing) { onPick(existing.id); setOpen(false); return; }
    const finishName = FINISH_NAMES[fin] || fin;
    const baseName = String(base.name || "");
    // Swap the size in the name ('8" x 48"') and the finish after the last comma.
    let name = /\d+(\.\d+)?"\s*x\s*\d+(\.\d+)?"/.test(baseName) ? baseName.replace(/\d+(\.\d+)?"\s*x\s*\d+(\.\d+)?"/, `${w}" x ${l}"`) : `${w}" x ${l}" ${baseName}`;
    name = /,\s*[^,]+$/.test(name) ? name.replace(/,\s*[^,]+$/, `, ${finishName}`) : `${name}, ${finishName}`;
    const steps = { ...(base.steps || defaultSteps()) };
    if (fin === "BRS") steps.brush = true;
    const np = {
      id: uid(), sku, name, kind: base.kind || "board", category: base.category || "milled",
      thickness: base.thickness || "1", widthIn: w, lengthIn: l,
      sfPerBoard: Math.round((Number(w) * Number(l) / 144) * 10000) / 10000,
      steps, conversions: (base.conversions || []).map((c) => ({ ...c, key: uid() })),
      ...(base.boardsPerUnit ? { boardsPerUnit: base.boardsPerUnit } : {}),
      ...(base.boardsPerBox ? { boardsPerBox: base.boardsPerBox } : {}),
      // Same length packs into the same box. A longer cut needs a longer
      // box, so that's left for someone to pick.
      ...(base.boxProductId && String(base.lengthIn) === String(l) ? { boxProductId: base.boxProductId } : {}),
      unitLabel: base.unitLabel || "ea", onHand: 0,
      notes: `Made from ${base.sku} on ${today()}.`,
    };
    onCreate(np);
    // Handed along too: the new SKU isn't in the product list until the
    // next render, and the line needs its size now to redo the square feet.
    onPick(np.id, np);
    setOpen(false);
  };
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-xs" style={{ color: C.gold, fontWeight: 700, alignSelf: "center" }}>
        + Other size or finish
      </button>
    );
  }
  const small = { ...inputStyle, width: 64, padding: "6px 8px" };
  return (
    <div className="w-full rounded-sm px-3 py-2 flex items-end gap-2 flex-wrap" style={{ background: "#FBF6EC", border: `1px solid ${C.gold}` }}>
      <Field label="Width in" w={70}><input style={small} inputMode="numeric" value={w} onChange={(e) => setW(e.target.value.replace(/\D/g, "").slice(0, 2))} /></Field>
      <Field label="Length in" w={70}><input style={small} inputMode="numeric" value={l} onChange={(e) => setL(e.target.value.replace(/\D/g, "").slice(0, 2))} /></Field>
      <Field label="Finish" w={130}>
        <select style={{ ...inputStyle, padding: "6px 8px" }} value={fin} onChange={(e) => setFin(e.target.value)}>
          {Object.entries(FINISH_NAMES).map(([k, n]) => <option key={k} value={k}>{k} · {n}</option>)}
        </select>
      </Field>
      <div className="flex items-center gap-2" style={{ paddingBottom: 6 }}>
        <span style={{ fontFamily: MONO, fontWeight: 800 }}>{sku || "…"}</span>
        <Btn kind="moss" onClick={make}>{existing ? "Use it" : "Create"}</Btn>
        <Btn onClick={() => setOpen(false)}><X size={13} /></Btn>
      </div>
    </div>
  );
}

// Wood arrives on pallets that need a scannable label; paint and packing
// don't. Missing category is treated as wood, matching the rest of the app.
const producesUnits = (product) => !!product && ["wood", "milled"].includes(product.category || "wood");

// Boards per pallet for a SKU, falling back to a same-size sibling
// (185RAW borrows 185N's 300) so one unfilled field doesn't break the
// auto-fill for the whole size family.
function boardsPerPalletFor(products, sku) {
  const exact = products.find((p) => sameSku(p.sku, sku));
  const direct = Number(exact?.boardsPerUnit) || 0;
  if (direct > 0) return direct;
  const size = skuSizeKey(sku);
  const sibling = size && products.find((p) => skuSizeKey(p.sku) === size && Number(p.boardsPerUnit) > 0);
  if (sibling) return Number(sibling.boardsPerUnit);
  return standardBoardsPerUnit(exact);
}
// Company standard when a SKU doesn't say (Ero, Oct 29): a unit of 1x8 is
// 300 boards and a unit of 1x6 is 400, whatever the length. One-off units
// (a special order) just get their count typed on the line.

function vendorPriceFor(supplier, sku, painted) {
  const pricing = supplier?.pricing || {};
  if (painted) {
    const p = Number(pricing.paint);
    if (p > 0) return p;
  }
  const size = skuSizeKey(sku);
  const v = size ? Number(pricing[size]) : NaN;
  return v > 0 ? v : null;
}

/* What the vendor actually gets paid: the goods, and nothing else. Freight
   is still recorded on the PO, but it is billed separately and must not be
   folded into the figure being matched against a vendor invoice. Landed cost
   (goods + freight) is what costing and margin want, and stays available.

   Both derive from the lines rather than the stored totalCost, so purchase
   orders written before this rule — whose stored total had shipping baked
   in — read correctly too. */
const poGoodsTotal = (po) => (po.lines || []).reduce((s, l) => s + (Number(l.cost) || 0), 0);
const poLandedTotal = (po) => poGoodsTotal(po) + (Number(po.shippingCost) || 0);

function NewPurchaseOrderModal({ suppliers, products, editingPO, receivingPO, onClose, onCreate, onUpdate, onReceive, countedSince = "" }) {
  const [alreadyCounted, setAlreadyCounted] = useState(!!countedSince);
  // New lines start empty and make you choose — pre-selecting a SKU meant a
  // half-filled line could be submitted as whatever happened to be default.
  const blankLine = () => ({ key: uid(), item: "", other: false, boardCount: "", copies: "1", costPerBoard: "", painted: false });
  const isEditing = !!editingPO;
  const isReceiving = !!receivingPO;
  const sourcePO = editingPO || receivingPO;

  const initialShipChoice = sourcePO
    ? (["Leo/Allison", "3PL"].includes(sourcePO.shipVia) ? sourcePO.shipVia : (sourcePO.shipVia ? "Other" : "Leo/Allison"))
    : "Leo/Allison";
  const initialLines = sourcePO?.lines?.length
    ? sourcePO.lines.map((l) => {
        const boards = Number(l.boardCount) || 0;
        const copies = Number(l.copies) || 1;
        const costPerBoard = boards > 0 ? (Number(l.cost) || 0) / (boards * copies) : (Number(l.cost) || 0);
        const liveProduct = l.productId ? products.find((p) => p.id === l.productId) : null;
        const item = liveProduct?.sku || l.sizeLabel || "";
        const isKnownProduct = products.some((p) => sameSku(p.sku, item));
        return { key: uid(), item, other: item !== "" && !isKnownProduct, boardCount: l.boardCount ?? "", copies: String(copies), costPerBoard: costPerBoard || "", painted: !!l.painted };
      })
    : [blankLine()];

  const [number, setNumber] = useState(sourcePO?.number || "");
  const [supplierId, setSupplierId] = useState(sourcePO?.supplierId || "");
  const [date, setDate] = useState(sourcePO?.date || today());
  const [shipViaChoice, setShipViaChoice] = useState(initialShipChoice);
  const [shipViaOther, setShipViaOther] = useState(initialShipChoice === "Other" ? sourcePO?.shipVia || "" : "");
  const [paymentStatus, setPaymentStatus] = useState(sourcePO?.paymentStatus || "Unpaid");
  const [paidVia, setPaidVia] = useState(sourcePO?.paidVia || "");
  const [shippingCost, setShippingCost] = useState(sourcePO?.shippingCost || "");
  const [notes, setNotes] = useState(sourcePO?.note || "");
  const [lines, setLines] = useState(initialLines);

  // De-duped: SKUs are free text and two products can end up sharing one.
  // A duplicated <option> key breaks React's reconciliation, and a repeated
  // entry in the picker is just confusing.
  // Favorites first, then everything else, each alphabetized — the buyer's
  // usual sizes sit at the top instead of being hunted for.
  const sizeOptions = (() => {
    const seen = new Set();
    return products
      .filter((p) => !p.archived)
      .slice()
      .sort(bySkuFavoritesFirst)
      .filter((p) => (seen.has(p.sku) ? false : (seen.add(p.sku), true)))
      .map((p) => ({ sku: p.sku, favorite: !!p.favorite }));
  })();

  const supplier = suppliers.find((x) => x.id === supplierId);

  /* Auto-fill cost and pallet size when the vendor, the item, or the
     painted flag changes — but only where the crew hasn't typed their own
     number. `autoCost`/`autoBoards` remember what we filled in last, so a
     field still holding our value gets refreshed while a hand-entered one
     is left alone. Both stay fully editable. */
  const applyLine = (key, patch) => setLines((prev) => prev.map((l) => {
    if (l.key !== key) return l;
    const next = { ...l, ...patch };
    const product = products.find((p) => sameSku(p.sku, next.item));

    const price = vendorPriceFor(supplier, next.item, next.painted);
    const costUntouched = !next.costPerBoard || String(next.costPerBoard) === String(next.autoCost ?? "");
    if (price != null && costUntouched) {
      next.costPerBoard = price;
      next.autoCost = price;
    }

    const perPallet = boardsPerPalletFor(products, next.item);
    const boardsUntouched = !next.boardCount || String(next.boardCount) === String(next.autoBoards ?? "");
    if (perPallet > 0 && boardsUntouched) {
      next.boardCount = perPallet;
      next.autoBoards = perPallet;
    }
    return next;
  }));

  const updateLine = (key, patch) => applyLine(key, patch);

  // Fill every line that's still on our numbers — on open, and again
  // whenever the vendor changes.
  useEffect(() => {
    setLines((prev) => prev.map((l) => {
      const next = { ...l };
      const price = vendorPriceFor(supplier, l.item, l.painted);
      if (price != null && (!l.costPerBoard || String(l.costPerBoard) === String(l.autoCost ?? ""))) {
        next.costPerBoard = price;
        next.autoCost = price;
      }
      const perPallet = boardsPerPalletFor(products, l.item);
      if (perPallet > 0 && (!l.boardCount || String(l.boardCount) === String(l.autoBoards ?? ""))) {
        next.boardCount = perPallet;
        next.autoBoards = perPallet;
      }
      return next;
    }));
  }, [supplierId]);
  const removeLine = (key) => setLines(lines.length > 1 ? lines.filter((l) => l.key !== key) : lines);

  // A line is "inventory" if it has a quantity — that's what bumps the
  // matched SKU's on-hand. Lines without a quantity are just recorded as
  // a cost (parts, fees, whatever isn't stock).
  const lineTotal = (l) => {
    const boards = Number(l.boardCount) || 0;
    const copies = Math.max(1, Math.floor(Number(l.copies) || 1));
    return boards > 0 ? (Number(l.costPerBoard) || 0) * boards * copies : (Number(l.costPerBoard) || 0);
  };

  const validLines = lines.filter((l) => l.item.trim() !== "");
  const totalUnits = validLines.reduce((sum, l) => (Number(l.boardCount) > 0 ? sum + Math.max(1, Math.floor(Number(l.copies) || 1)) : sum), 0);
  const linesCost = validLines.reduce((sum, l) => sum + lineTotal(l), 0);
  // Goods only — freight is recorded separately, not billed here.
  const totalCost = linesCost;
  const canSubmit = supplierId && date && validLines.length > 0;
  const shipVia = shipViaChoice === "Other" ? shipViaOther : shipViaChoice;

  // Matches ANY product by exact SKU now — wood, paint, or packing — not
  // just raw wood. Physical pallet "units" only make sense for wood
  // board stock though, so those are still the only ones that generate
  // trackable units below; a paint or packing match just bumps on-hand.
  const matchAnyBySku = (text) => products.find((p) => sameSku(p.sku, text)) || null;

  const buildLinesAndUnits = (poId) => {
    const createdUnits = [];
    const boardsBySize = {};
    for (const l of validLines) {
      const qty = Number(l.boardCount) || 0;
      if (qty <= 0) continue; // non-inventory line — cost only, no units
      const copies = Math.max(1, Math.floor(Number(l.copies) || 1));
      const matched = matchAnyBySku(l.item);
      if (matched) boardsBySize[matched.id] = (boardsBySize[matched.id] || 0) + qty * copies;
      // Physical pallet units (and therefore printable labels) are for wood
      // coming in, which is what `category` says. This used to test
      // `kind === "board"` — but `kind` describes how quantities are
      // entered, and anything added through Inventory's "Add item" defaults
      // to "each". A wood SKU created that way silently produced no unit
      // and no label while still bumping on-hand, so the PO looked right
      // and the pallet had nothing to print.
      if (matched && producesUnits(matched)) {
        for (let i = 0; i < copies; i++) {
          createdUnits.push({
            id: uid(), poId, sizeLabel: l.item, productId: matched?.id || null,
            boardCount: qty, boardsRemaining: qty,
            receivedDate: date,
          });
        }
      }
    }
    // Sequential "1 of 14" numbering, grouped by size — spans every line
    // that contributed to that size, so 13 full pallets + 1 partial (from
    // a separate row) still number 1 through 14 together.
    const bySize = {};
    createdUnits.forEach((u) => { (bySize[u.sizeLabel] = bySize[u.sizeLabel] || []).push(u); });
    Object.values(bySize).forEach((group) => {
      group.forEach((u, i) => { u.seq = i + 1; u.seqTotal = group.length; });
    });
    return { createdUnits, boardsBySize };
  };

  const submit = () => {
    if (!canSubmit) return;
    const poId = sourcePO ? sourcePO.id : uid();
    const { createdUnits, boardsBySize } = buildLinesAndUnits(poId);
    const po = {
      id: poId, supplierId, date, shipVia, paymentStatus, paidVia,
      shippingCost: Number(shippingCost) || 0,
      lines: validLines.map((l) => ({ sizeLabel: l.item, productId: matchAnyBySku(l.item)?.id || null, boardCount: Number(l.boardCount) || 0, copies: Math.max(1, Math.floor(Number(l.copies) || 1)), cost: lineTotal(l), painted: !!l.painted })),
      totalCost, note: notes,
      status: isReceiving ? "received" : (sourcePO?.status || "received"),
      ...(sourcePO ? { number } : {}),
    };
    if (isReceiving) onReceive({ original: receivingPO, po, units: createdUnits, boardsBySize, alreadyCounted });
    else if (isEditing) onUpdate({ original: editingPO, po, units: createdUnits, boardsBySize });
    else onCreate({ po, units: createdUnits, boardsBySize });
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-2xl mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>{isReceiving ? "Receive shipment" : isEditing ? "Edit purchase order" : "New purchase order"}</div>
          <CloseBtn onClose={onClose} />
        </div>

        {isReceiving && (
          <div className="mb-3 text-sm rounded-sm px-3 py-2" style={{ background: C.paper, border: `1px solid ${C.kraftDark}`, color: C.faint }}>
            Confirm what actually showed up — adjust quantities below if they differ from what was ordered. Submitting will print labels and {alreadyCounted ? "mark it received without changing on-hand stock." : "add this material to on-hand stock."}
          </div>
        )}
        {isReceiving && (
          <label className="mb-3 flex items-start gap-2 text-sm rounded-sm px-3 py-2 cursor-pointer"
            style={{ background: alreadyCounted ? "#FFF6DD" : C.paper, border: `1px solid ${alreadyCounted ? C.gold : C.kraftDark}` }}>
            <input type="checkbox" className="mt-0.5" checked={alreadyCounted} onChange={(e) => setAlreadyCounted(e.target.checked)} />
            <span>
              <strong>Already in our inventory count.</strong> It arrived before we last counted, so don't add it to on-hand again.
              {countedSince && <span style={{ color: C.faint }}> These items were counted {countedSince}, after this shipment's date, so this is checked for you.</span>}
            </span>
          </label>
        )}

        {sourcePO && (
          <Field label="PO #"><input style={{ ...inputStyle, fontFamily: MONO }} value={number} onChange={(e) => setNumber(e.target.value)} /></Field>
        )}
        <div className="grid grid-cols-2 gap-3 mt-2">
          <Field label="Vendor" required>
            <select style={inputStyle} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">— select vendor —</option>
              {suppliers.filter((s) => !s.hidden).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          <Field label="Date" required><input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        </div>
        <div className="grid grid-cols-2 gap-3 mt-2">
          <Field label="Shipped via">
            <select style={inputStyle} value={shipViaChoice} onChange={(e) => setShipViaChoice(e.target.value)}>
              <option>Leo/Allison</option>
              <option>3PL</option>
              <option>Other</option>
            </select>
            {shipViaChoice === "Other" && (
              <input style={{ ...inputStyle, marginTop: 6 }} value={shipViaOther} onChange={(e) => setShipViaOther(e.target.value)} placeholder="Describe how it's getting here" />
            )}
          </Field>

        </div>
        <div className="grid grid-cols-2 gap-3 mt-2">
          <Field label="Payment status">
            <select style={inputStyle} value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value)}>
              <option>Unpaid</option>
              <option>Paid</option>
              <option>Partial</option>
            </select>
          </Field>
          <Field label="Paid via"><input style={inputStyle} value={paidVia} onChange={(e) => setPaidVia(e.target.value)} placeholder="Cash, check, Melio…" /></Field>
        </div>

        <div className="mt-4 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>What was bought</div>
          <div className="space-y-2">
            {lines.map((l) => {
              const total = lineTotal(l);
              const isInventory = Number(l.boardCount) > 0;
              const totalUnitsForLine = Math.max(1, Math.floor(Number(l.copies) || 1)) * (Number(l.boardCount) || 0);
              const paintedPrice = Number(supplier?.pricing?.paint) || 0;
              const cleanPrice = vendorPriceFor(supplier, l.item, false);
              return (
                <div key={l.key} className="flex flex-wrap gap-2 items-end">
                  <Field label="Item / size" w={130} required>
                    <select
                      style={inputStyle}
                      value={l.other ? "__other__" : l.item}
                      onChange={(e) => {
                        if (e.target.value === "__other__") updateLine(l.key, { other: true, item: "" });
                        else updateLine(l.key, { other: false, item: e.target.value });
                      }}
                    >
                      <option value="">— Select SKU —</option>
                      {sizeOptions.map((o) => <option key={o.sku} value={o.sku}>{o.favorite ? "★ " : ""}{o.sku}</option>)}
                      <option value="__other__">Other (not inventory)…</option>
                    </select>
                    {l.other && (
                      <input style={{ ...inputStyle, marginTop: 6 }} value={l.item} onChange={(e) => updateLine(l.key, { item: e.target.value })} placeholder="Describe what this is" />
                    )}
                  </Field>
                  {(() => {
                    const matchedProduct = matchAnyBySku(l.item);
                    const unitWord = matchedProduct ? (matchedProduct.category === "paint" ? "gal" : matchedProduct.kind === "board" ? "boards" : "units") : "boards";
                    return (
                      <>
                        <Field label={`${unitWord}/unit`} w={90}><input type="number" style={inputStyle} value={l.boardCount} onChange={(e) => updateLine(l.key, { boardCount: e.target.value })} /></Field>
                        <Field label="× units" w={70}><input type="number" min="1" style={inputStyle} value={l.copies} onChange={(e) => updateLine(l.key, { copies: e.target.value })} /></Field>
                      </>
                    );
                  })()}
                  <button onClick={() => removeLine(l.key)} disabled={lines.length === 1} className="opacity-40 hover:opacity-100 disabled:opacity-15 mb-2"><Trash2 size={16} /></button>

                  <div className="w-full flex flex-wrap items-center gap-3" style={{ marginTop: -4 }}>
                    <div className="flex items-center gap-3">
                      {/* Clean/painted still drives which vendor rate GNWS Office
                          applies; the rates themselves aren't shown on the floor. */}
                      {[[false, "Clean"], [true, "Painted"]].map(([val, label]) => (
                        <label key={String(val)} className="flex items-center gap-1.5 text-xs" style={{ fontFamily: MONO, color: C.faint, cursor: "pointer" }}>
                          <input
                            type="radio" name={`painted-${l.key}`} checked={!!l.painted === val}
                            onChange={() => updateLine(l.key, { painted: val })}
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                    {(() => {
                      const mp = matchAnyBySku(l.item);
                      const qty = Number(l.boardCount) || 0;
                      if (!l.item.trim() || qty <= 0) return null;
                      if (!mp) return (
                        <span className="text-xs flex items-center gap-1" style={{ color: C.warn, fontFamily: MONO }}>
                          <AlertTriangle size={11} /> "{l.item}" isn't an inventory SKU — cost only, no labels or stock
                        </span>
                      );
                      if (!producesUnits(mp)) return (
                        <span className="text-xs flex items-center gap-1" style={{ color: C.faint, fontFamily: MONO }}>
                          {mp.category} item — adds to stock, no pallet labels
                        </span>
                      );
                      return (
                        <span className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>
                          {Math.max(1, Math.floor(Number(l.copies) || 1))} label{Math.max(1, Math.floor(Number(l.copies) || 1)) === 1 ? "" : "s"} will print
                        </span>
                      );
                    })()}
                    {supplierId && l.item && vendorPriceFor(supplier, l.item, l.painted) == null && (
                      <span className="text-xs flex items-center gap-1" style={{ color: C.warn, fontFamily: MONO }}>
                        <AlertTriangle size={11} /> no {l.painted ? "painted" : ""} price on file for {supplier?.name} — enter it by hand
                      </span>
                    )}
                    {l.painted && paintedPrice === 0 && supplierId && (
                      <span className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>
                        (add a painted price on {supplier?.name}'s vendor card to auto-fill this)
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <Btn onClick={() => setLines([...lines, blankLine()])}><Plus size={14} /> Add another line</Btn>
        </div>

        <Field label="Notes"><textarea style={{ ...inputStyle, minHeight: 60, marginTop: 8 }} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>

        <div className="mt-3 pt-3 flex items-center justify-between" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="text-sm" style={{ color: C.faint }}>
            {validLines.length > 0
              ? `${totalUnits} unit${totalUnits === 1 ? "" : "s"}`
              : "Add at least one line"}
            {isEditing && <div className="mt-1">If any of this PO's units have already been sorted from, their board counts won't change — only cost and other details will update.</div>}
          </div>
          <Btn kind="primary" onClick={submit} disabled={!canSubmit} big>
            <Printer size={16} /> {isReceiving ? "Receive shipment & print labels" : isEditing ? "Save changes" : "Create PO & print labels"}
          </Btn>
        </div>
      </div>
    </div>
  );
}


function ReceivingTab({ suppliers, purchaseOrders, onPOChange, units, onUnitsChange, products, onProductsChange, runGrouped, invLog = [] }) {
  const [printUnits, setPrintUnits] = useState(null);
  /* Payment is its own small edit on purpose. Going through the edit form
     would regenerate this PO's pallet units with fresh ids, which would
     silently invalidate every label already printed and stuck on the wood. */
  const setPaid = (po, paymentStatus) =>
    onPOChange(purchaseOrders.map((p) => (p.id === po.id ? { ...p, paymentStatus } : p)));

  const [newPOOpen, setNewPOOpen] = useState(false);
  const [editingPO, setEditingPO] = useState(null);
  const [receivingPO, setReceivingPO] = useState(null);
  const [openPOId, setOpenPOId] = useState(null);

  const removePO = (id) => {
    runGrouped(() => {
      onPOChange(purchaseOrders.filter((p) => p.id !== id));
      onUnitsChange(units.filter((u) => u.poId !== id));
    });
  };
  const removeUnit = (id) => onUnitsChange(units.filter((u) => u.id !== id));

  const supplierFor = (poId) => {
    const po = purchaseOrders.find((p) => p.id === poId);
    return suppliers.find((s) => s.id === po?.supplierId);
  };

  // Creating a PO does three things at once: saves the PO record, creates
  // the physical received units it generated, and bumps the matching
  // raw-size product's on-hand board count — that last part used to be a
  // disconnected manual step nobody was actually doing.
  const handleCreatePO = ({ po, units: createdUnits, boardsBySize }) => {
    const numberedPO = { ...po, number: nextNumber(purchaseOrders, "PO") };
    runGrouped(() => {
      onPOChange([numberedPO, ...purchaseOrders]);
      onUnitsChange([...createdUnits, ...units]);
      onProductsChange(products.map((p) => {
        const bump = boardsBySize[p.id];
        return bump ? { ...p, onHand: (Number(p.onHand) || 0) + bump } : p;
      }), { reason: "receive" });
    });
    setNewPOOpen(false);
    setPrintUnits(createdUnits);
  };

  // Editing is safe to fully regenerate (delete + recreate the physical
  // units, adjust on-hand by the delta) ONLY if nothing on this PO has
  // been touched yet — i.e. every unit still has its full board count.
  // If any unit has already been partially or fully sorted from, we leave
  // units and inventory alone and only update the PO's own fields, so we
  // never silently erase real sorting history.
  //
  // A PO that's still just "ordered" (placed from GNWS Office, nothing
  // physically received yet) has no units at all and never bumped
  // on-hand — editing it here must only touch the PO's own fields, never
  // units or inventory, or the revert-then-rebump math below would
  // wrongly subtract stock that was never added. That case is handled by
  // "Receive" (handleReceivePO), not by editing.
  const handleUpdatePO = ({ original, po, units: newUnits, boardsBySize }) => {
    if (original.status === "ordered") {
      onPOChange(purchaseOrders.map((p) => (p.id === original.id ? po : p)));
      setEditingPO(null);
      return;
    }

    const poUnits = units.filter((u) => u.poId === original.id);
    const untouched = poUnits.every((u) => Number(u.boardsRemaining) === Number(u.boardCount));

    runGrouped(() => {
      if (untouched) {
        const revertBySize = {};
        (original.lines || []).forEach((l) => {
          if (Number(l.boardCount) > 0 && l.productId) {
            revertBySize[l.productId] = (revertBySize[l.productId] || 0) + Number(l.boardCount) * Number(l.copies || 1);
          }
        });
        onProductsChange(products.map((p) => {
          let onHand = Number(p.onHand) || 0;
          if (revertBySize[p.id]) onHand -= revertBySize[p.id];
          if (boardsBySize[p.id]) onHand += boardsBySize[p.id];
          return onHand === (Number(p.onHand) || 0) ? p : { ...p, onHand };
        }));
        onUnitsChange([...newUnits, ...units.filter((u) => u.poId !== original.id)]);
      }
      onPOChange(purchaseOrders.map((p) => (p.id === original.id ? po : p)));
    });
    if (untouched && newUnits.length > 0) setPrintUnits(newUnits);
    setEditingPO(null);
  };

  // Turns an "ordered" PO (placed from GNWS Office, no physical units
  // yet) into a "received" one: generates the QR-labeled units from
  // whatever quantities were confirmed in the modal (may differ from
  // what was originally ordered), bumps on-hand, and flips status —
  // mirrors handleCreatePO but keeps the existing id/number instead of
  // minting a new one.
  // "Already counted" (Ero, Dec 9): material that showed up before the
  // last inventory count is already in on-hand, so receiving it marks the
  // PO received and prints labels without adding it a second time.
  const handleReceivePO = ({ original, po, units: newUnits, boardsBySize, alreadyCounted }) => {
    runGrouped(() => {
      onPOChange(purchaseOrders.map((p) => (p.id === original.id ? po : p)));
      onUnitsChange([...newUnits, ...units]);
      if (!alreadyCounted) {
        onProductsChange(products.map((p) => {
          const bump = boardsBySize[p.id];
          return bump ? { ...p, onHand: (Number(p.onHand) || 0) + bump } : p;
        }), { reason: "receive", note: `Received ${po.number || "PO"}` });
      }
    });
    setPrintUnits(newUnits);
    setReceivingPO(null);
  };

  const outstandingCount = units.filter((u) => Number(u.boardsRemaining) > 0).length;

  return (
    <div>
      <div className="max-w-3xl">
          <div className="flex flex-wrap gap-2 mb-4">
            <Btn kind="primary" onClick={() => setNewPOOpen(true)}><Plus size={14} /> New purchase order</Btn>
            {/* "Outstanding" meant nothing to anyone reading it. This is every
                pallet in the yard that still has boards left on it. */}
            <Btn onClick={() => setPrintUnits(units.filter((u) => Number(u.boardsRemaining) > 0))} disabled={outstandingCount === 0}>
              <Printer size={14} /> Labels for every pallet still on hand ({outstandingCount})
            </Btn>
          </div>

          {purchaseOrders.length === 0 && (
            <div className="rounded-sm p-8 text-center" style={{ background: C.panel, border: `1px dashed ${C.kraftDark}` }}>
              <div style={{ color: C.faint }}>No purchase orders yet. Create one to receive material.</div>
            </div>
          )}

          <div className="space-y-2">
            {purchaseOrders.map((po) => {
              const sup = suppliers.find((s) => s.id === po.supplierId);
              const poUnits = units.filter((u) => u.poId === po.id);
              const open = openPOId === po.id;
              const totalBoards = (po.lines || []).reduce((sum, l) => sum + (Number(l.boardCount) || 0) * (Number(l.copies) || 1), 0);
              const isOrdered = po.status === "ordered";
              return (
                <div key={po.id} className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${isOrdered ? C.warn : C.kraftDark}` }}>
                  <button onClick={() => setOpenPOId(open ? null : po.id)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3">
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 14 }}>{po.number ? `${po.number} · ` : ""}{sup?.name || "Unknown vendor"}</div>
                      <div className="text-xs mt-0.5" style={{ color: C.faint, fontFamily: MONO }}>
                        {po.date} · {num(totalBoards)} boards
                        {!isOrdered ? ` · ${poUnits.length} unit${poUnits.length === 1 ? "" : "s"}` : ""}

                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isOrdered && (
                        <span className="px-2 py-0.5 rounded-sm text-xs" style={{ fontFamily: MONO, background: C.warn, color: "#fff" }}>Ordered</span>
                      )}
                      <span className="px-2 py-0.5 rounded-sm text-xs" style={{ fontFamily: MONO, background: po.paymentStatus === "Paid" ? C.moss : C.kraft, color: po.paymentStatus === "Paid" ? "#fff" : C.ink }}>
                        {po.paymentStatus || "Unpaid"}
                      </span>
                    </div>
                  </button>

                  {open && (
                    <div className="px-4 pb-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <div className="grid gap-1 mt-3 text-sm">
                        {po.shipVia && <div><span style={{ color: C.faint }}>Ship via: </span>{po.shipVia}</div>}
                        {po.paidVia && <div><span style={{ color: C.faint }}>Paid via: </span>{po.paidVia}</div>}
                        {po.note && <div><span style={{ color: C.faint }}>Notes: </span>{po.note}</div>}
                      </div>

                      {(po.lines || []).length > 0 && (
                        <div className="mt-3">
                          <div className="text-xs mb-1" style={{ color: C.faint, fontFamily: MONO }}>LINE ITEMS</div>
                          {po.lines.map((l, i) => (
                            <div key={i} className="text-sm flex justify-between px-2 py-1" style={{ background: C.paper }}>
                              <span>{l.sizeLabel} — {num(l.boardCount)} bd × {l.copies}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {isOrdered ? (
                        <div className="mt-3 text-sm flex items-center gap-1.5" style={{ color: C.warn }}>
                          <AlertTriangle size={13} /> Not yet received — nothing here has hit on-hand stock.
                        </div>
                      ) : (
                        <div className="mt-3">
                          <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
                            <div className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>RECEIVED UNITS</div>
                            {poUnits.length > 0 && (
                              <Btn onClick={() => setPrintUnits(poUnits)}>
                                <Printer size={13} /> Print this PO's labels ({poUnits.length})
                              </Btn>
                            )}
                          </div>
                          {poUnits.map((u) => (
                            <div key={u.id} className="flex items-center justify-between gap-2 px-2 py-1.5 text-sm" style={{ borderBottom: `1px solid ${C.kraft}` }}>
                              <span style={{ fontFamily: MONO }}>{u.sizeLabel}{u.seqTotal ? ` · ${u.seq} of ${u.seqTotal}` : ""} · {num(u.boardsRemaining)}/{num(u.boardCount)} bd left</span>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {/* A bare icon was too easy to miss on a phone. */}
                                <button
                                  onClick={() => setPrintUnits([u])} title="Print just this label"
                                  className="flex items-center gap-1 px-2 py-1 rounded-sm"
                                  style={{ fontFamily: MONO, fontSize: 11, color: C.ink, border: `1px solid ${C.kraftDark}` }}
                                >
                                  <Tag size={12} /> Label
                                </button>
                                <button onClick={() => removeUnit(u.id)} className="opacity-40 hover:opacity-100 p-1"><Trash2 size={13} /></button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="mt-3 flex gap-2 flex-wrap">
                        {isOrdered && (
                          <Btn kind="primary" onClick={() => setReceivingPO(po)}><Printer size={13} /> Receive shipment</Btn>
                        )}
                        <Btn onClick={() => setPaid(po, (po.paymentStatus || "Unpaid") === "Paid" ? "Unpaid" : "Paid")}>
                          <Check size={13} /> {(po.paymentStatus || "Unpaid") === "Paid" ? "Mark unpaid" : "Mark paid"}
                        </Btn>
                        <Btn onClick={() => setEditingPO(po)}><Pencil size={13} /> Edit</Btn>
                        <Btn onClick={() => removePO(po.id)}><Trash2 size={13} /> Delete this PO</Btn>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
      </div>

      {newPOOpen && (
        <NewPurchaseOrderModal suppliers={suppliers} products={products} onClose={() => setNewPOOpen(false)} onCreate={handleCreatePO} />
      )}

      {editingPO && (
        <NewPurchaseOrderModal suppliers={suppliers} products={products} editingPO={editingPO} onClose={() => setEditingPO(null)} onUpdate={handleUpdatePO} />
      )}

      {receivingPO && (
        <NewPurchaseOrderModal suppliers={suppliers} products={products} receivingPO={receivingPO} onClose={() => setReceivingPO(null)} onReceive={handleReceivePO}
          countedSince={(() => {
            const arrived = receivingPO.pickupDate || receivingPO.date || "";
            const ids = (receivingPO.lines || []).map((l) => l.productId).filter(Boolean);
            const counts = (invLog || []).filter((e) => e.reason === "count" && ids.includes(e.productId) && (e.at || "").slice(0, 10) >= arrived);
            return counts.length ? counts.map((e) => e.at).sort().slice(-1)[0].slice(0, 10) : "";
          })()} />
      )}

      {printUnits && printUnits.length > 0 && (
        <LabelPrintView units={printUnits} supplierFor={supplierFor} onClose={() => setPrintUnits(null)} />
      )}
    </div>
  );
}

/* ---------------- Runs ----------------
   A run is one process on one kind of stock, pulled from as many orders
   as need it: "Rip, 7 in" across six orders, or 400 SF ripped for stock
   with no order at all. Orders still say what's owed to whom and when;
   runs say what the crew is running today.

   Every order line already carries the steps it needs. The Runs tab
   groups every step still open across all orders the way each machine
   is set up (see runGroupFor) and offers each group as a run. Pack and
   Ship stay with the order, since those are per customer. Finishing a
   run marks that step done on every line in it. Work on a run is logged with the same Start / Stop as an
   order, and its hours are shared out to each order by square feet. */
const stepLabel = (id) => WORK_STEPS.find((s) => s.id === id)?.label || id;
const RUN_STEPS = PROCESS_STEPS.filter((s) => s.id !== "pack" && s.id !== "ship");
// How each machine's run is grouped, the way the shop sets it up: the gang
// rip runs every order of one width in a day, the paint machine every
// order of one color, and everything else (resaw, the mill trip, chop...)
// runs all of its orders together once it's set up.
// Width in whole inches: the line's own setting first, then the product's
// width, then whatever the SKU or name says (TNG-748 and 1/2" X 7" are 7).
function lineWidthIn(line, product) {
  if (Number(line.runWidth) > 0) return Math.round(Number(line.runWidth));
  const w = Number(product?.widthIn);
  if (w > 0) return Math.round(w);
  const sku = skuKey(product?.sku);
  let m = /^[A-Z0-9]+-(\d)\d{2}\b/i.exec(sku);
  if (m) return Number(m[1]);
  m = /^1(\d)\d[A-Z]*$/i.exec(sku);
  if (m) return Number(m[1]);
  m = /x\s*(\d+(?:\.\d+)?)\s*(?:["\u201d]|in\b)/i.exec(`${sku} ${product?.name || ""}`);
  return m ? Math.round(Number(m[1])) : 0;
}
function runGroupFor(step, line, product, wo) {
  if (step === "rip") {
    const w = lineWidthIn(line, product);
    return w ? { key: `w${w}`, label: `${w} in` } : { key: "w?", label: "width not set" };
  }
  if (step === "paint") {
    const c = linePaintColor(line, product, wo);
    return c ? { key: `c${c.toLowerCase()}`, label: c } : { key: "c?", label: "color not set" };
  }
  return { key: "all", label: "All" };
}
const runLineKey = (woId, lineId) => `${woId}:${lineId}`;
const runTitle = (step, groupLabel) => (groupLabel && groupLabel !== "All" ? `${stepLabel(step)} · ${groupLabel}` : `${stepLabel(step)} · all orders`);

function runLines(run, workOrders, products = []) {
  return (run.lines || []).map((rl) => {
    const wo = workOrders.find((w) => w.id === rl.woId);
    const line = wo?.lines?.find((l) => l.id === rl.lineId);
    if (!line) return null;
    return { wo, line, product: products.find((p) => p.id === line.productId), sf: Number(line.qtySF) || 0 };
  }).filter(Boolean);
}
const runSF = (run, workOrders) => runLines(run, workOrders).reduce((a, x) => a + x.sf, 0) + (Number(run.stockSF) || 0);

function estimateRun(run, workOrders, goals) {
  const sf = runSF(run, workOrders);
  const r = { step: run.step, label: stepLabel(run.step), sf, hours: 0, ...stepSfRate(run.step, goals) };
  if (r.rate > 0) r.hours = sf / r.rate;
  return { rows: sf ? [r] : [], hours: r.hours, missing: sf && !r.rate ? [r] : [], unsized: 0 };
}

const entryManSec = (e) => Number(e.seconds) * (e.crew?.length || String(e.by || "").split(" + ").filter(Boolean).length || 1);

// Man-hours already logged against this order, by step: its own batches,
// plus its square-foot share of every run it was in.
function loggedManSecondsByStep(sortLog, woId, runs = [], workOrders = []) {
  const out = {};
  const shares = {};
  runs.forEach((r) => {
    const total = runSF(r, workOrders);
    if (!total) return;
    const mine = runLines(r, workOrders).filter((x) => x.wo.id === woId).reduce((a, x) => a + x.sf, 0);
    if (mine) shares[r.id] = mine / total;
  });
  (sortLog || []).forEach((e) => {
    if (!(Number(e.seconds) > 0)) return;
    const k = logStep(e);
    if (e.workOrderId && e.workOrderId === woId) out[k] = (out[k] || 0) + entryManSec(e);
    else if (e.runId && shares[e.runId]) out[k] = (out[k] || 0) + entryManSec(e) * shares[e.runId];
  });
  return out;
}
function loggedManSecondsForRun(sortLog, runId) {
  const out = {};
  (sortLog || []).forEach((e) => {
    if (e.runId !== runId || !(Number(e.seconds) > 0)) return;
    const k = logStep(e);
    out[k] = (out[k] || 0) + entryManSec(e);
  });
  return out;
}

// Every step an open order line still needs, unless it's already in an
// open run for that step. Not only the next step: the crew doesn't always
// tick off sorting before the gang rip day, and a 7" order should still
// show up for that day.
function runCandidates(workOrders, runs, products) {
  const taken = new Set();
  runs.filter((r) => r.status !== "done").forEach((r) => (r.lines || []).forEach((rl) => taken.add(`${runLineKey(rl.woId, rl.lineId)}:${r.step}`)));
  const out = [];
  workOrders.filter((w) => ACTIVE_WO_STATUSES.includes(w.status) && !w.archived).forEach((wo) => {
    (wo.lines || []).forEach((line) => {
      if (line.done) return;
      const product = products.find((p) => p.id === line.productId);
      if (product && isService(product)) return;
      RUN_STEPS.forEach((st) => {
        if (!line.steps?.[st.id] || line.stepsDone?.[st.id]) return;
        if (taken.has(`${runLineKey(wo.id, line.id)}:${st.id}`)) return;
        const g = runGroupFor(st.id, line, product, wo);
        out.push({ wo, line, product, step: st.id, groupKey: `${st.id}|${g.key}`, groupLabel: g.label, sf: Number(line.qtySF) || 0 });
      });
    });
  });
  return out;
}
const byShipDate = (a, b) => (a.wo.shipDate || "9999").localeCompare(b.wo.shipDate || "9999");
const shortDate = (d) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "";
};

function RunLineRow({ item, onOpenWO, right }) {
  return (
    <div className="flex items-center gap-2 px-3 py-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
      <div className="flex-1 min-w-0">
        <div className="text-sm" style={{ fontWeight: 700 }}>
          {onOpenWO
            ? <button className="underline" onClick={() => onOpenWO(item.wo.id)}>{item.wo.number}</button>
            : item.wo.number}
          <span style={{ fontWeight: 400, color: C.faint }}> · {item.wo.customerName || "No customer"}</span>
        </div>
        <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
          {item.product?.sku || item.line.desc || "Custom item"} · {fmtConv(item.sf)} SF{item.wo.shipDate ? ` · ships ${shortDate(item.wo.shipDate)}` : ""}
        </div>
      </div>
      {right}
    </div>
  );
}

function RunBuilder({ init, candidates, onCreate, onClose }) {
  useBackLayer(true, onClose);
  const stockMode = !!init.stock;
  const [step, setStep] = useState(init.step || "rip");
  const [groupLabel, setGroupLabel] = useState(init.groupLabel || "");
  const [picked, setPicked] = useState(() => new Set((init.items || []).map((c) => runLineKey(c.wo.id, c.line.id))));
  const [stockSF, setStockSF] = useState("");
  const [notes, setNotes] = useState("");
  const pool = (stockMode ? candidates.filter((c) => c.step === step) : init.items || []).slice().sort(byShipDate);
  const chosen = pool.filter((c) => picked.has(runLineKey(c.wo.id, c.line.id)));
  const total = chosen.reduce((a, c) => a + c.sf, 0) + (Number(stockSF) || 0);
  const toggle = (k) => setPicked((prev) => { const n = new Set(prev); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const canCreate = chosen.length > 0 || Number(stockSF) > 0;

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-lg mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>{stockMode ? "New run" : `New run: ${runTitle(step, groupLabel)}`}</div>
          <CloseBtn onClose={onClose} />
        </div>
        {stockMode && (
          <div className="grid grid-cols-2 gap-3 mb-3">
            <Field label="Step">
              <select style={inputStyle} value={step} onChange={(e) => { setStep(e.target.value); setPicked(new Set()); }}>
                {RUN_STEPS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </Field>
            <Field label={step === "rip" ? "Width" : step === "paint" ? "Color" : "What's running"}>
              <input style={inputStyle} value={groupLabel} onChange={(e) => setGroupLabel(e.target.value)} placeholder={step === "rip" ? "e.g. 7 in" : step === "paint" ? "e.g. White" : "optional"} />
            </Field>
          </div>
        )}
        <div className="text-sm mb-2" style={{ color: C.faint }}>
          {pool.length ? "Orders in this run. Uncheck any that should wait." : "No open order lines need this step right now. You can still run it for stock."}
        </div>
        {pool.length > 0 && (
          <div className="rounded-sm mb-3" style={{ border: `1px solid ${C.kraft}`, background: C.paper }}>
            {pool.map((c) => {
              const k = runLineKey(c.wo.id, c.line.id);
              return (
                <RunLineRow
                  key={k} item={c}
                  right={(
                    <input type="checkbox" checked={picked.has(k)} onChange={() => toggle(k)} style={{ width: 20, height: 20 }} />
                  )}
                />
              );
            })}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Extra for stock (SF)">
            <input type="number" style={inputStyle} value={stockSF} onChange={(e) => setStockSF(e.target.value)} placeholder="0" />
          </Field>
          <div className="flex items-end pb-1" style={{ fontFamily: MONO, fontWeight: 800 }}>
            {fmtConv(total)} SF total
          </div>
        </div>
        <Field label="Notes">
          <textarea style={{ ...inputStyle, minHeight: 50 }} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Anything the crew should know about this run" />
        </Field>
        <div className="mt-4 flex gap-2">
          <Btn onClick={onClose}>Cancel</Btn>
          <Btn kind="primary" big disabled={!canCreate} onClick={() => onCreate({ step, groupLabel: groupLabel.trim() || "All", items: chosen, stockSF, notes })}>
            <Check size={15} /> Make the run
          </Btn>
        </div>
      </div>
    </div>
  );
}

function RunDetail({ run, onChange, onDelete, onBack, workOrders, products, candidates, sortLog, goals, team, onAddTeamMember, onOpenWO, onStopAndLog, onFinish, onReopen }) {
  const [startOpen, setStartOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const session = useWorkSession({ target: run, kind: "run", onSessionsChange: (patch) => onChange({ ...run, ...patch }), onStopAndLog });
  const items = runLines(run, workOrders, products);
  const missing = (run.lines || []).length - items.length;
  const sf = runSF(run, workOrders);
  const orders = new Set(items.map((x) => x.wo.id)).size;
  const done = run.status === "done";
  const addable = candidates.filter((c) => c.step === run.step).sort(byShipDate);
  // StartWorkModal speaks work orders, so a run hands it one line carrying
  // just its own step.
  const asOrder = { id: run.id, number: run.number, customerName: `${stepLabel(run.step)} run`, lines: [{ id: "run", productId: items[0]?.product?.id || run.stockProductId || "", steps: { [run.step]: true } }] };
  const removeLine = (woId, lineId) => onChange({ ...run, lines: run.lines.filter((rl) => !(rl.woId === woId && rl.lineId === lineId)) });
  const addLine = (c) => onChange({ ...run, lines: [...(run.lines || []), { woId: c.wo.id, lineId: c.line.id }] });

  return (
    <div className="max-w-3xl mx-auto">
      <div className="mb-4"><Btn onClick={onBack}><ChevronLeft size={14} /> All runs</Btn></div>

      <div className="rounded-sm p-3 mb-3" style={{ background: C.ink, color: "#fff" }}>
        <div style={{ fontSize: 18, fontWeight: 800 }}>{runTitle(run.step, run.groupLabel)}</div>
        <div className="mt-0.5" style={{ fontFamily: MONO, fontSize: 12, color: C.kraftDark }}>
          {run.number} · {fmtConv(sf)} SF · {orders} order{orders === 1 ? "" : "s"}{Number(run.stockSF) > 0 ? ` + ${fmtConv(run.stockSF)} SF stock` : ""}
          {done ? ` · done ${shortDate(run.doneAt)}` : ""}
        </div>
        <div className="mt-2"><WorkSessionBar session={session} onStartClick={() => setStartOpen(true)} canStart={!done} /></div>
      </div>

      <div className="rounded-sm mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="px-3 py-2 flex items-center justify-between" style={{ fontWeight: 800 }}>
          <span>In this run</span>
          {!done && <Btn onClick={() => setAdding(!adding)}><Plus size={13} /> Add orders</Btn>}
        </div>
        {items.length === 0 && <div className="px-3 py-3 text-sm" style={{ color: C.faint, borderTop: `1px solid ${C.kraft}` }}>No orders, this one's for stock.</div>}
        {items.slice().sort(byShipDate).map((x) => (
          <RunLineRow
            key={runLineKey(x.wo.id, x.line.id)} item={x} onOpenWO={onOpenWO}
            right={!done && (
              <button onClick={() => removeLine(x.wo.id, x.line.id)} title="Take out of this run" className="opacity-50 hover:opacity-100"><X size={16} /></button>
            )}
          />
        ))}
        {missing > 0 && <div className="px-3 py-2 text-xs" style={{ color: C.warn, borderTop: `1px solid ${C.kraft}` }}>{missing} line{missing === 1 ? " is" : "s are"} no longer on its order.</div>}
        {adding && (
          <div style={{ borderTop: `2px solid ${C.kraftDark}`, background: C.paper }}>
            <div className="px-3 py-2 text-xs" style={{ color: C.faint }}>Open lines that need {stepLabel(run.step)} next. Tap + to add.</div>
            {addable.length === 0 && <div className="px-3 pb-3 text-sm" style={{ color: C.faint }}>Nothing else is waiting on this step.</div>}
            {addable.map((c) => (
              <RunLineRow
                key={runLineKey(c.wo.id, c.line.id)} item={c}
                right={(
                  <span className="flex items-center gap-2">
                    <span style={{ fontFamily: MONO, fontSize: 10, color: C.faint }}>{c.groupLabel}</span>
                    <button onClick={() => addLine(c)} title="Add to this run"><Plus size={18} /></button>
                  </span>
                )}
              />
            ))}
          </div>
        )}
        <div className="px-3 py-3 grid gap-3 sm:grid-cols-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <Field label="Extra for stock (SF)">
            <input type="number" style={inputStyle} value={run.stockSF || ""} disabled={done} onChange={(e) => onChange({ ...run, stockSF: e.target.value })} />
          </Field>
          <Field label="Notes">
            <textarea style={{ ...inputStyle, minHeight: 40 }} value={run.notes || ""} onChange={(e) => onChange({ ...run, notes: e.target.value })} />
          </Field>
        </div>
      </div>

      <WorkPanel target={run} kind="run" session={session} goals={goals} sortLog={sortLog} runs={[]} workOrders={workOrders} onStartClick={() => setStartOpen(true)} canStart={!done} />

      <div className="flex gap-2 flex-wrap mb-8">
        {done
          ? <Btn onClick={() => onReopen(run)}><RotateCcw size={14} /> Reopen run</Btn>
          : (
            <Btn
              kind="moss" big
              onClick={() => (session.active ? window.alert("Stop the clock and log the boards first.") : onFinish(run))}
            >
              <Check size={16} /> Run done: mark {stepLabel(run.step)} done on {items.length} line{items.length === 1 ? "" : "s"}
            </Btn>
          )}
        <Btn onClick={onDelete}><Trash2 size={14} /> Delete run</Btn>
      </div>

      {startOpen && (
        <StartWorkModal
          wo={asOrder} isRun products={products} team={team} onAddTeamMember={onAddTeamMember}
          onClose={() => setStartOpen(false)}
          onStart={(jobs) => { setStartOpen(false); session.start(jobs); }}
        />
      )}
    </div>
  );
}

// The board count form, full screen over whatever tab you're on.
function LogOverlay({ job, queued, onClose, onTimeOnly, onBackToClock, children }) {
  useBackLayer(true, onClose);
  const [secs, setSecs] = useState(Number(job.seconds) || 0);
  const [editing, setEditing] = useState(false);
  useEffect(() => { setSecs(Number(job.seconds) || 0); setEditing(false); }, [job.nonce]);
  return (
    <div className="fixed inset-0 z-40 overflow-auto p-3 sm:p-6" style={{ background: C.paper }}>
      <div className="max-w-2xl mx-auto">
        <div className="flex items-start justify-between mb-3 gap-2">
          <div>
            <div style={{ fontWeight: 800, fontSize: 18 }}>Log the work: {stepLabel(job.step)}</div>
            <div style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
              {job.label || (job.step === "sorting" ? "Scanned unit" : "")}
              {queued.length ? ` · then ${queued.map((q) => stepLabel(q.step)).join(", ")}` : ""}
            </div>
          </div>
          <CloseBtn onClose={onClose} />
        </div>
        {job.fromClock && onBackToClock && (
          <div className="rounded-sm p-3 mb-3 flex items-center justify-between gap-2 flex-wrap" style={{ background: C.panel, border: `1px solid ${C.kraft}` }}>
            <div className="text-sm">Not done yet? Put it back on the clock, paused, and log it later.</div>
            <Btn onClick={onBackToClock}><Pause size={13} /> Back on the clock</Btn>
          </div>
        )}
        {/* Counting boards is optional. The time still counts toward the
            order and the crew's hours; stock just doesn't move. */}
        {job.fromClock && onTimeOnly && (
          <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `2px solid ${C.moss}` }}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <div style={{ fontWeight: 800 }}>Just log the time</div>
                <div className="text-xs" style={{ color: C.faint }}>No board count needed. Inventory stays as it is.</div>
              </div>
              <div style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800 }}>{fmtDuration(secs)}</div>
            </div>
            {editing ? (
              <div className="mt-3"><TimeEdit seconds={secs} onSave={(v) => { setSecs(v); setEditing(false); }} onCancel={() => setEditing(false)} /></div>
            ) : (
              <div className="mt-3 flex gap-2 flex-wrap">
                <Btn kind="moss" big onClick={() => onTimeOnly(secs)}><Check size={16} /> Log {fmtDuration(secs)} of {stepLabel(job.step)}</Btn>
                <Btn onClick={() => setEditing(true)}><Clock size={13} /> Edit time</Btn>
              </div>
            )}
            {job.step !== "load" && <div className="mt-3 text-xs" style={{ color: C.faint }}>Or count the boards below if this batch moved stock.</div>}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

/* A phone that has had the app open since before an update keeps running
   the old version until it reloads, so the crew can be looking at
   screens that don't match what everyone else has. This checks for a
   newer version every few minutes and whenever the app comes back to the
   front, and offers a one-tap update. */
function useNewVersion() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const mine = document.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute("src");
    if (!mine) return; // local dev, nothing to compare
    let stopped = false;
    const check = async () => {
      try {
        const html = await (await fetch(`/?v=${Date.now()}`, { cache: "no-store" })).text();
        const live = /<script[^>]+type="module"[^>]+src="([^"]+)"/.exec(html)?.[1];
        if (!stopped && live && live !== mine) setReady(true);
      } catch { /* offline: try again later */ }
    };
    const t = setInterval(check, 5 * 60 * 1000);
    const onVis = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stopped = true; clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, []);
  return ready;
}
function NewVersionBar() {
  const ready = useNewVersion();
  if (!ready) return null;
  return (
    <button onClick={() => window.location.reload()} className="fixed left-1/2 -translate-x-1/2 bottom-4 z-50 px-4 py-3 rounded-sm shadow-lg"
      style={{ background: C.moss, color: "#fff", fontWeight: 800, fontSize: 14 }}>
      The app was updated. Tap here to load the new version.
    </button>
  );
}

/* ---------------- Work log ----------------
   Every piece of work that's been logged, newest first, in one place:
   who, which step, which order, how long, how many boards. Any entry can
   be fixed (time, crew, step, order, counts) or deleted, and time that
   never got clocked can be added by hand. */
function WorkLogView({ sortLog, products, workOrders, team, formerCrew = [], onAddTeamMember, onProductsChange, onUpdateSort, onDeleteSort, onAddEntry, onOpenWO }) {
  const [from, setFrom] = useState(addDays(today(), -14));
  const [to, setTo] = useState(today());
  const [person, setPerson] = useState("");
  const [step, setStep] = useState("");
  const [editing, setEditing] = useState(null);
  const [adding, setAdding] = useState(false);
  const [limit, setLimit] = useState(60);
  // People who've moved on stay in the history but drop to a "Former crew"
  // group at the bottom of the picker (Ero, Dec 9).
  const allPeople = [...new Set((sortLog || []).flatMap((e) => (e.crew?.length ? e.crew : String(e.by || "").split(" + ")).filter(Boolean)))].sort();
  const people = allPeople.filter((n) => !formerCrew.includes(n));
  const formerPeople = allPeople.filter((n) => formerCrew.includes(n));
  const rows = (sortLog || [])
    .filter((e) => (!from || (e.date || "") >= from) && (!to || (e.date || "") <= to))
    .filter((e) => !step || logStep(e) === step)
    .filter((e) => !person || (e.crew?.length ? e.crew : String(e.by || "").split(" + ")).includes(person))
    .slice().sort(byNewest);
  const totalSec = rows.reduce((a, e) => a + (Number(e.seconds) > 0 ? entryManSec(e) : 0), 0);
  const woOf = (e) => workOrders.find((w) => w.id === e.workOrderId);
  const sel = { ...inputStyle, padding: "6px 8px", fontSize: 13 };

  return (
    <div>
      <div className="flex flex-wrap items-end gap-2 mb-3">
        <Btn kind="primary" onClick={() => setAdding(true)}><Plus size={14} /> Add work by hand</Btn>
        <Field label="From" w={140}><input type="date" style={sel} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To" w={140}><input type="date" style={sel} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Field label="Who" w={130}>
          <select style={sel} value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Everyone</option>
            {people.map((n) => <option key={n} value={n}>{n}</option>)}
            {formerPeople.length > 0 && (
              <optgroup label="Former crew">
                {formerPeople.map((n) => <option key={n} value={n}>{n}</option>)}
              </optgroup>
            )}
          </select>
        </Field>
        <Field label="Step" w={130}>
          <select style={sel} value={step} onChange={(e) => setStep(e.target.value)}>
            <option value="">All steps</option>
            {WORK_STEPS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
        </Field>
      </div>
      <div className="mb-2" style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
        {rows.length} {rows.length === 1 ? "entry" : "entries"} · {fmtManHours(totalSec)} man-hrs
      </div>
      <div className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        {rows.length === 0 ? (
          <div className="px-4 py-8 text-center text-sm" style={{ color: C.faint }}>No work logged in this range.</div>
        ) : rows.slice(0, limit).map((e) => {
          const wo = woOf(e);
          const secs = Number(e.seconds) || 0;
          const bIn = logBoardsIn(e), bOut = logBoardsOut(e);
          return (
            <div key={e.id} className="px-4 py-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint, width: 84, flexShrink: 0 }}>{e.date}</span>
              <span style={{ fontWeight: 700, minWidth: 90 }}>{e.by || (e.crew || []).join(" + ") || "no name"}</span>
              <span style={{ minWidth: 70 }}>{stepLabel(logStep(e))}</span>
              <span style={{ fontFamily: MONO, fontWeight: 800, minWidth: 60 }}>{secs ? fmtDuration(secs).slice(0, 5) : "no time"}</span>
              <span className="basis-full sm:basis-0 sm:flex-1 min-w-0" style={{ color: C.faint, fontSize: 12 }}>
                {wo ? <button className="underline" onClick={() => onOpenWO(wo.id)}>{woTitle(wo) || wo.number}</button> : (e.workOrderNumber || e.runNumber || "not tied to an order")}
                {e.timeOnly ? " · time only" : bIn || bOut ? ` · ${num(bIn)} in → ${num(bOut)} out` : ""}
                {e.description ? ` · ${e.description}` : ""}
              </span>
              <span className="flex items-center gap-2 shrink-0">
                <button onClick={() => setEditing(e)} title="Edit" className="opacity-60 hover:opacity-100"><Pencil size={14} /></button>
                <button onClick={() => { if (window.confirm(`Delete this ${stepLabel(logStep(e))} entry (${e.by || "no name"}, ${e.date})?${bIn || bOut ? " Its board counts come back out of inventory." : ""}`)) onDeleteSort(e); }} title="Delete" className="opacity-60 hover:opacity-100"><Trash2 size={14} /></button>
              </span>
            </div>
          );
        })}
      </div>
      {rows.length > limit && <div className="mt-3"><Btn onClick={() => setLimit(rows.length)}>Show all {rows.length}</Btn></div>}

      {editing && (
        <EditLogModal
          entry={editing} products={products} workOrders={workOrders}
          team={team} onAddTeamMember={onAddTeamMember} onProductsChange={onProductsChange}
          onSave={(updated) => { onUpdateSort(editing, updated); setEditing(null); }}
          onClose={() => setEditing(null)}
        />
      )}
      {adding && (
        <AddWorkModal team={team} onAddTeamMember={onAddTeamMember} workOrders={workOrders}
          onSave={(entry) => { onAddEntry(entry); setAdding(false); }} onClose={() => setAdding(false)} />
      )}
    </div>
  );
}

// Time that was worked but never clocked: who, what step, which order,
// what day, how long. No boards, so inventory doesn't move.
function AddWorkModal({ team, onAddTeamMember, workOrders, onSave, onClose }) {
  useBackLayer(true, onClose);
  const [crew, setCrew] = useState([]);
  const [step, setStep] = useState("");
  const [woId, setWoId] = useState("");
  const [date, setDate] = useState(today());
  const [secs, setSecs] = useState(0);
  const open = workOrders.filter((w) => !w.archived && (ACTIVE_WO_STATUSES.includes(w.status) || w.status === "packed" || (w.status === "shipped" && shippedRecently(w))));
  const ok = crew.length && step && secs > 0;
  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-lg mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Add work by hand</div>
          <CloseBtn onClose={onClose} />
        </div>
        <Field label="Who" required><CrewSelect team={team} crew={crew} onChange={setCrew} onAddMember={onAddTeamMember} /></Field>
        <Field label="Step" required>
          <select style={{ ...inputStyle, marginTop: 6 }} value={step} onChange={(e) => setStep(e.target.value)}>
            <option value="">Pick a step</option>
            {WORK_STEPS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
        </Field>
        <Field label="Work order">
          <select style={{ ...inputStyle, marginTop: 6 }} value={woId} onChange={(e) => setWoId(e.target.value)}>
            <option value="">Not tied to an order</option>
            {open.map((w) => <option key={w.id} value={w.id}>{woPickLabel(w)}</option>)}
          </select>
        </Field>
        <Field label="Day"><input type="date" style={{ ...inputStyle, marginTop: 6 }} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <div className="mt-3 text-xs mb-1" style={{ color: C.faint, fontFamily: MONO }}>HOW LONG {secs > 0 ? `· ${fmtDuration(secs)}` : ""}</div>
        <TimeEdit seconds={secs} saveLabel="Set" onSave={setSecs} />
        <div className="mt-4">
          <Btn kind="primary" big disabled={!ok} onClick={() => {
            const wo = workOrders.find((w) => w.id === woId);
            onSave({
              id: uid(), date, by: crew.join(" + "), crew, step,
              batchLabel: `${stepLabel(step)}, time only`, timeOnly: true,
              workOrderId: woId, workOrderNumber: wo?.number || "",
              seconds: secs, startedAt: `${date}T12:00:00`,
            });
          }}><Check size={16} /> Add {secs > 0 ? fmtDuration(secs) : "work"}</Btn>
          {!ok && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick who, the step, and set how long (press Set).</div>}
        </div>
      </div>
    </div>
  );
}

function RunsTab({ runs, onRunsChange, workOrders, onWorkOrdersChange, products, sortLog, goals, team, onAddTeamMember, me, onOpenWO, onStopAndLog, onWOEvent }) {
  const [activeId, setActiveId] = useState(null);
  const [builder, setBuilder] = useState(null);
  const [showDone, setShowDone] = useState(false);
  useBackLayer(!!activeId, () => setActiveId(null));
  const active = runs.find((r) => r.id === activeId);
  const candidates = useMemo(() => runCandidates(workOrders, runs, products), [workOrders, runs, products]);
  const groups = useMemo(() => {
    const m = new Map();
    candidates.forEach((c) => {
      if (!m.has(c.groupKey)) m.set(c.groupKey, { key: c.groupKey, step: c.step, groupLabel: c.groupLabel, items: [] });
      m.get(c.groupKey).items.push(c);
    });
    const order = (id) => PROCESS_STEPS.findIndex((s) => s.id === id);
    return [...m.values()].sort((a, b) => order(a.step) - order(b.step) || b.items.reduce((s, x) => s + x.sf, 0) - a.items.reduce((s, x) => s + x.sf, 0));
  }, [candidates]);
  const openRuns = runs.filter((r) => r.status !== "done").sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
  const doneRuns = runs.filter((r) => r.status === "done").sort((a, b) => (b.doneAt || "").localeCompare(a.doneAt || ""));

  const updateRun = (run) => onRunsChange(runs.map((r) => (r.id === run.id ? run : r)));
  const woIdsOf = (run) => [...new Set((run.lines || []).map((rl) => rl.woId))];
  const createRun = ({ step, groupLabel, items, stockSF, notes }) => {
    const run = {
      id: uid(), number: nextNumber(runs, "RUN"), step, groupLabel,
      lines: items.map((c) => ({ woId: c.wo.id, lineId: c.line.id })),
      stockSF: stockSF || "", notes: notes || "", status: "open",
      createdAt: new Date().toISOString(), createdBy: me || "",
    };
    onRunsChange([run, ...runs]);
    woIdsOf(run).forEach((id) => onWOEvent(id, `Added to run ${run.number} (${stepLabel(step)}, ${groupLabel})`));
    setBuilder(null);
    setActiveId(run.id);
  };
  // Marks the run's step done on every line in it, which is what moves
  // those lines on to their next step here.
  const setStepDone = (run, isDone) => {
    const keys = new Set((run.lines || []).map((rl) => runLineKey(rl.woId, rl.lineId)));
    onWorkOrdersChange(workOrders.map((wo) => (
      (wo.lines || []).some((l) => keys.has(runLineKey(wo.id, l.id)))
        ? { ...wo, lines: wo.lines.map((l) => (keys.has(runLineKey(wo.id, l.id)) ? { ...l, stepsDone: { ...(l.stepsDone || {}), [run.step]: isDone } } : l)) }
        : wo
    )));
  };
  const finishRun = (run) => {
    setStepDone(run, true);
    updateRun({ ...run, status: "done", doneAt: new Date().toISOString() });
    woIdsOf(run).forEach((id) => onWOEvent(id, `${stepLabel(run.step)} done in run ${run.number}`));
  };
  const reopenRun = (run) => {
    setStepDone(run, false);
    updateRun({ ...run, status: "open", doneAt: "" });
    woIdsOf(run).forEach((id) => onWOEvent(id, `Run ${run.number} reopened, ${stepLabel(run.step)} not done`));
  };
  const deleteRun = (run) => {
    if (!window.confirm(`Delete ${run.number}? Boards already logged stay logged.`)) return;
    onRunsChange(runs.filter((r) => r.id !== run.id));
    setActiveId(null);
  };

  if (active) {
    return (
      <RunDetail
        run={active} onChange={updateRun} onDelete={() => deleteRun(active)} onBack={() => setActiveId(null)}
        workOrders={workOrders} products={products} candidates={candidates} sortLog={sortLog} goals={goals}
        team={team} onAddTeamMember={onAddTeamMember} onOpenWO={onOpenWO} onStopAndLog={onStopAndLog}
        onFinish={finishRun} onReopen={reopenRun}
      />
    );
  }

  const runCard = (r) => {
    const sf = runSF(r, workOrders);
    const n = new Set(runLines(r, workOrders).map((x) => x.wo.id)).size;
    return (
      <button key={r.id} onClick={() => setActiveId(r.id)} className="text-left rounded-sm p-3 hover:opacity-90" style={{ background: C.panel, border: `1px solid ${woSessions(r).length ? C.moss : C.kraftDark}` }}>
        <div style={{ fontWeight: 800, fontSize: 16 }}>{runTitle(r.step, r.groupLabel)}</div>
        <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
          {r.number} · {fmtConv(sf)} SF · {n} order{n === 1 ? "" : "s"}{r.status === "done" ? ` · done ${shortDate(r.doneAt)}` : ""}
        </div>
        <ClockBadge wo={r} />
      </button>
    );
  };

  return (
    <div className="max-w-3xl">
      <div className="flex items-center justify-between mb-3 gap-2 flex-wrap">
        <div style={{ fontWeight: 800, fontSize: 20 }}>Runs</div>
        <Btn onClick={() => setBuilder({ stock: true, step: "rip" })}><Plus size={14} /> New run</Btn>
      </div>

      <div style={{ fontWeight: 800, fontSize: 13, color: C.faint, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 0.5 }} className="mb-2">Running</div>
      {openRuns.length === 0
        ? <div className="text-sm mb-5" style={{ color: C.faint }}>No open runs. Make one from what's ready below.</div>
        : <div className="grid gap-2 sm:grid-cols-2 mb-5">{openRuns.map(runCard)}</div>}

      <div style={{ fontWeight: 800, fontSize: 13, color: C.faint, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 0.5 }} className="mb-2">Ready to run</div>
      {groups.length === 0 ? (
        <div className="text-sm mb-5" style={{ color: C.faint }}>Every open order line is either in a run or has no steps left before packing.</div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 mb-5">
          {groups.map((g) => {
            const sf = g.items.reduce((a, x) => a + x.sf, 0);
            const n = new Set(g.items.map((x) => x.wo.id)).size;
            const skus = [...new Set(g.items.map((x) => x.product?.sku || x.line.desc || "Custom"))];
            return (
              <button key={g.key} onClick={() => setBuilder({ step: g.step, groupLabel: g.groupLabel, items: g.items })} className="text-left rounded-sm p-3 hover:opacity-90" style={{ background: C.paper, border: `1px dashed ${C.kraftDark}` }}>
                <div style={{ fontWeight: 800, fontSize: 16 }}>{runTitle(g.step, g.groupLabel)}</div>
                <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{n} order{n === 1 ? "" : "s"} · {fmtConv(sf)} SF</div>
                <div className="mt-1 text-xs" style={{ color: C.faint }}>{skus.slice(0, 4).join(", ")}{skus.length > 4 ? ` +${skus.length - 4}` : ""}</div>
                <div className="mt-1.5 text-xs" style={{ fontWeight: 700, color: C.moss }}>Make a run <ChevronRight size={12} style={{ display: "inline" }} /></div>
              </button>
            );
          })}
        </div>
      )}

      {doneRuns.length > 0 && (
        <>
          <button onClick={() => setShowDone(!showDone)} className="mb-2" style={{ fontWeight: 800, fontSize: 13, color: C.faint, fontFamily: MONO, textTransform: "uppercase", letterSpacing: 0.5 }}>
            Done ({doneRuns.length}) {showDone ? "▲" : "▼"}
          </button>
          {showDone && <div className="grid gap-2 sm:grid-cols-2 mb-5">{doneRuns.slice(0, 30).map(runCard)}</div>}
        </>
      )}

      {builder && <RunBuilder init={builder} candidates={candidates} onCreate={createRun} onClose={() => setBuilder(null)} />}
    </div>
  );
}


/* ---------------- Walk-in prices ----------------
   What the crew charges a retail or walk-in customer, per board. Ero's
   rule: sorted boards $1.25 a board foot, painted $1.00, unsorted $0.80,
   rounded to the nearest dollar a board. Prices come from each board's
   size in the catalog, so a new size shows up here on its own. Old growth
   and mushroom wood aren't on it yet: the crew asks Ero for those.
   Wholesale and online prices live in GNWS Office, not here. */
const WALKIN_RATE = { N: 1.25, P: 1.0, RAW: 0.8 };
const WALKIN_GRADES = [["N", "Sorted", "Non-painted"], ["P", "Painted", "Sorted"], ["RAW", "Unsorted", "As it comes"]];
// Milled product per square foot, from the wholesale price guide Ero made
// for Huasna (Ethica-Wood-Price-Guide-Jethro-v6, July 2026). He said that's
// good enough for walk-ins. Painted colors are the guide's Paint column.
const WALKIN_MILLED = [
  { group: '5" S3S thin, 5/16 x 5 x 45"', items: [
    ["S3S-545-NAT", 5.0], ["S3S-545-BRS", 5.5],
    ["S3S-545-BLK", 6.0], ["S3S-545-BLU", 6.0], ["S3S-545-GRY", 6.0], ["S3S-545-RED", 6.0],
    ["S3S-545-TAN", 6.0], ["S3S-545-UMB", 6.0], ["S3S-545-WHT", 6.0],
  ] },
  { group: '7" S3S, 1/2 x 7 x 48"', items: [["S3S 1/2\u201d X 7\u201d X 4\u2019", 6.0]] },
  { group: '7" Shiplap', items: [["SHP-748-NAT", 6.5], ["SHP-748-BRS", 7.0]] },
  { group: '5" T&G', items: [["TNG-548-NAT", 6.0], ["TNG-548-BRS", 6.5]] },
  { group: '7" T&G', items: [["TNG-748-NAT", 6.5], ["TNG-748-BRS", 7.0]] },
  // Not on the guide, so Ero said to assume these: chopped boards (the old
  // "end trim", renamed CHP Nov 2026) at what the website gets ($80 a box
  // of 10 is about $3/SF), the 1/4" S3S a bit over Rockin' Wood's $4.50,
  // and slat lap at the website price ($12.65).
  { group: "Chopped boards", items: [["CHP-848-NAT", 3.0], ["CHP-845-NAT", 3.0], ["CHP-648-NAT", 3.0]] },
  { group: '1/4" S3S, 1/4 x 7 x 55"', items: [["S3S-755-NAT", 5.0]] },
  { group: "Acoustic slat wall (slat lap)", items: [["SLT-748-NAT", 12.65], ["SLT-756-NAT", 12.65]] },
];
const boardFeet = (p) => {
  const t = Number(p.thickness) || 1, w = Number(p.widthIn) || 0, l = Number(p.lengthIn) || 0;
  return (t * w * (l / 12)) / 12;
};

function WalkInPricesTab({ products }) {
  const rows = useMemo(() => {
    const bySize = new Map();
    products.forEach((p) => {
      if (isArchivedProduct(p)) return;
      const m = /^(\d{3,4})(N|P|RAW)$/i.exec(skuKey(p.sku));
      if (!m || !(boardFeet(p) > 0)) return;
      const grade = m[2].toUpperCase();
      const key = m[1];
      if (!bySize.has(key)) bySize.set(key, { key, label: `${num(Number(p.thickness) || 1)}x${num(p.widthIn)}x${num(Number(p.lengthIn) / 12, Number(p.lengthIn) % 12 ? 1 : 0)}`, bf: boardFeet(p), cells: {} });
      bySize.get(key).cells[grade] = { product: p, price: Math.round(boardFeet(p) * WALKIN_RATE[grade]) };
    });
    return [...bySize.values()].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  }, [products]);
  const milled = WALKIN_MILLED.map((g) => ({
    group: g.group,
    items: g.items.map(([sku, perSF]) => ({ sku, perSF, product: products.find((p) => sameSku(p.sku, sku) && !isArchivedProduct(p)) })).filter((m) => m.product),
  })).filter((g) => g.items.length);

  // Tap a price, type how many, see the total. Nothing is saved.
  const [pick, setPick] = useState(null);
  const [count, setCount] = useState("");
  const picked = pick ? rows.find((r) => r.key === pick.key)?.cells[pick.grade] : null;
  const total = picked && Number(count) > 0 ? picked.price * Number(count) : null;

  return (
    <div className="max-w-3xl">
      <div style={{ fontWeight: 800, fontSize: 20 }}>Walk-in prices</div>
      <div className="text-sm mb-4" style={{ color: C.faint }}>
        Per board, for retail and walk-in customers. Tap a price to add up an order.
        Old growth, mushroom wood and big orders: ask Ero.
      </div>

      <div className="rounded-sm mb-4 px-4 py-3 flex items-center gap-3 flex-wrap" style={{ background: "#FBF6EC", border: `2px solid ${C.gold}` }}>
        {picked ? (
          <>
            <div style={{ fontWeight: 800 }}>{picked.product.sku} · ${picked.price} a board</div>
            <input
              inputMode="numeric" placeholder="How many boards" value={count}
              onChange={(e) => setCount(e.target.value.replace(/[^0-9]/g, ""))}
              style={{ ...inputStyle, width: 170 }}
            />
            {total !== null && <div style={{ fontWeight: 800, fontSize: 22 }}>= {money(total)}</div>}
          </>
        ) : (
          <div className="text-sm" style={{ color: C.faint }}>Tap any price below to start.</div>
        )}
      </div>

      <div className="rounded-sm overflow-hidden" style={{ border: `1px solid ${C.kraftDark}`, background: C.panel }}>
        <div className="grid" style={{ gridTemplateColumns: "1.2fr repeat(3, 1fr)", background: C.ink, color: "#fff", fontFamily: MONO, fontSize: 12 }}>
          <div className="px-3 py-2">Board</div>
          {WALKIN_GRADES.map(([g, label, sub]) => (
            <div key={g} className="px-3 py-2 text-center">{label}<div style={{ opacity: 0.6, fontSize: 10 }}>{sub}</div></div>
          ))}
        </div>
        {rows.map((r) => (
          <div key={r.key} className="grid items-center" style={{ gridTemplateColumns: "1.2fr repeat(3, 1fr)", borderTop: `1px solid ${C.kraft}` }}>
            <div className="px-3 py-2">
              <div style={{ fontWeight: 800, fontSize: 16 }}>{r.label}</div>
              <div style={{ color: C.faint, fontSize: 11, fontFamily: MONO }}>{r.key} · {num(r.bf, 2)} BF</div>
            </div>
            {WALKIN_GRADES.map(([g]) => {
              const cell = r.cells[g];
              const on = pick && pick.key === r.key && pick.grade === g;
              return (
                <div key={g} className="px-1 py-1 text-center">
                  {cell ? (
                    <button
                      onClick={() => { setPick({ key: r.key, grade: g }); setCount(""); }}
                      className="w-full rounded-sm py-2"
                      style={{ fontWeight: 800, fontSize: 20, background: on ? C.moss : "transparent", color: on ? "#fff" : C.ink, border: `1px solid ${on ? C.moss : "transparent"}` }}
                    >
                      ${cell.price}
                    </button>
                  ) : <span style={{ color: C.faint }}>-</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="text-xs mt-2" style={{ color: C.faint, fontFamily: MONO }}>
        Sorted $1.25, painted $1.00, unsorted $0.80 a board foot, rounded to the dollar.
      </div>

      {milled.length > 0 && (
        <div className="rounded-sm overflow-hidden mt-6" style={{ border: `1px solid ${C.kraftDark}`, background: C.panel }}>
          <div className="px-3 py-2" style={{ background: C.ink, color: "#fff", fontFamily: MONO, fontSize: 12 }}>Milled, per square foot</div>
          {milled.map((g) => (
            <div key={g.group} style={{ borderTop: `1px solid ${C.kraft}` }}>
              <div className="px-3 pt-2" style={{ fontWeight: 800, fontSize: 15 }}>{g.group}</div>
              {g.items.map((m) => {
                const finish = String(m.product.name || m.sku).split(/ - |, /).pop();
                return (
                  <div key={m.sku} className="px-3 py-1 flex justify-between items-center">
                    <div>{finish} <span style={{ color: C.faint, fontFamily: MONO, fontSize: 11 }}>{m.product.sku}</span></div>
                    <div style={{ fontWeight: 800, fontSize: 18 }}>${m.perSF.toFixed(2)} / SF</div>
                  </div>
                );
              })}
            </div>
          ))}
          <div className="px-3 py-2 text-xs" style={{ color: C.faint, fontFamily: MONO, borderTop: `1px solid ${C.kraft}` }}>
            S3S, shiplap and T&G from the wholesale price guide. A box is usually 20 SF (5") or 40 SF (7").
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- SKU picker ----------------
   Every stock picker on the shop floor uses this: it lists ALL products,
   not a role-filtered subset. The old filters (raw-only inbound,
   WIP-only outbound) meant the crew physically could not log real work —
   sorting or milling something that didn't already have a SKU in the
   right category was simply unselectable. Anything can be consumed and
   anything can be produced, and if the SKU doesn't exist yet it can be
   created right here rather than making someone stop and go set up
   inventory first. -------------------------------------------------- */

function SkuPicker({ products, value, onChange, onCreate, placeholder = "— Select SKU —", newRole = "wip" }) {
  const [creating, setCreating] = useState(false);
  const [newSku, setNewSku] = useState("");

  // Nobody sorts, rips or loads a truck with an installation, so services
  // stay out of every stock picker on the floor.
  const sorted = products.filter((p) => !isService(p)).slice().sort(bySkuFavoritesFirst);

  const create = () => {
    const sku = newSku.trim();
    if (!sku) return;
    const p = { id: uid(), sku, name: sku, kind: "board", category: "wood", role: newRole, onHand: 0 };
    onCreate(p);
    onChange(p.id);
    setNewSku("");
    setCreating(false);
  };

  if (creating) {
    return (
      <div className="flex items-center gap-2 flex-wrap" style={{ marginTop: 8 }}>
        <input
          autoFocus style={{ ...inputStyle, flex: "1 1 160px" }}
          placeholder="New SKU name" value={newSku}
          onChange={(e) => setNewSku(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") create(); if (e.key === "Escape") { setCreating(false); setNewSku(""); } }}
        />
        <Btn kind="moss" onClick={create}><Check size={13} /> Create</Btn>
        <Btn onClick={() => { setCreating(false); setNewSku(""); }}><X size={13} /> Cancel</Btn>
      </div>
    );
  }

  return (
    <ProductPicker
      products={sorted.filter((p) => !isArchivedProduct(p) || p.id === value)}
      value={value || ""}
      onChange={onChange}
      placeholder={placeholder}
      showStock
      style={{ marginTop: 8 }}
      onCreateNew={() => setCreating(true)}
      onCreateProduct={onCreate}
    />
  );
}

/* Shows the crew what "good" looks like for this step: the running
   historical average and a goal 10% above it. Once boards and a timer are
   on screen it also shows live pace against that goal, so you know where
   you stand before submitting rather than after. */
function RateTarget({ sortLog, step }) {
  const { rate, target, samples } = stepRate(sortLog, step);
  const hasHistory = samples > 0 && rate > 0;
  if (!hasHistory) return null;
  return (
    <div className="rounded-sm px-4 py-3 mb-4" style={{ background: "#FBF6EC", border: `2px solid ${C.gold}` }}>
      <div className="flex items-center gap-2" style={{ fontWeight: 800, fontSize: 18, color: C.gold }}>
        <Timer size={18} /> Target {num(target, 0)} boards per hour
      </div>
    </div>
  );
}

const shapeOfStep = (step) => (step === "sorting" ? "sorting" : "process");

// Full editor for one work-log entry (a Sort batch or a generalized process
// step). Time, crew, work order, and — now — which task this entry is are
// all real fields here, not just the numbers a batch sorted into: a batch
// logged under the wrong task (Rip instead of Chop) can be reassigned
// instead of deleted and redone. Reassigning across the Sort/everything-
// else divide resets the quantity fields that don't apply to the new
// shape — there's nothing sensible to carry a raw/N/P split into an
// inbound/outbound pair, or back.
function EditLogModal({ entry, products, workOrders, team, onAddTeamMember, onProductsChange, onSave, onClose }) {
  useBackLayer(true, onClose);
  const initialStep = entry.step || "sorting";
  const initialIsProcess = !!(entry.inboundProductId || entry.outboundProductId);
  const initialRaw = initialIsProcess ? null : resolveRawProduct(entry, products);

  // Only work orders still on the floor are pickable — but if this entry
  // is already tied to one that's since been packed or shipped, keep that
  // one in the list too, so editing something else on the entry doesn't
  // silently blank out its work order.
  const pickableWorkOrders = workOrders.filter((w) =>
    ACTIVE_WO_STATUSES.includes(w.status) || w.id === entry.workOrderId);

  const secs = Number(entry.seconds) || 0;
  const [form, setForm] = useState({
    step: initialStep,
    crew: entry.crew?.length ? entry.crew : (entry.by ? entry.by.split(" + ").filter(Boolean) : []),
    workOrderId: entry.workOrderId || "",
    h: String(Math.floor(secs / 3600)), m: String(Math.floor((secs % 3600) / 60)), s: String(secs % 60),
    description: entry.description || "",
    batchLabel: entry.batchLabel || "",
    rawProductId: initialRaw?.id || "",
    toNProductId: entry.toNProductId || "",
    toPProductId: entry.toPProductId || "",
    rawBoards: entry.rawBoards ?? "",
    toN: entry.toN ?? "",
    toP: entry.toP ?? "",
    toMill: entry.toMill ?? "",
    toWaste: entry.toWaste ?? "",
    inboundProductId: entry.inboundProductId || "",
    outboundProductId: entry.outboundProductId || "",
    inboundBoards: entry.inboundBoards ?? "",
    outboundBoards: entry.outboundBoards ?? "",
    wasteBoards: entry.wasteBoards ?? "",
  });
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));
  const isProcess = shapeOfStep(form.step) === "process";

  const setStep = (step) => {
    setForm((f) => {
      if (shapeOfStep(step) === shapeOfStep(f.step)) return { ...f, step };
      return shapeOfStep(step) === "sorting"
        ? { ...f, step, rawProductId: "", toNProductId: "", toPProductId: "", rawBoards: "", toN: "", toP: "", toMill: "", toWaste: "" }
        : { ...f, step, inboundProductId: "", outboundProductId: "", inboundBoards: "", outboundBoards: "", wasteBoards: "" };
    });
  };

  const rawProduct = products.find((p) => p.id === form.rawProductId);
  const familyN = products.find((p) => rawProduct?.groupId && p.groupId === rawProduct.groupId && p.role === "sortedN");
  const familyP = products.find((p) => rawProduct?.groupId && p.groupId === rawProduct.groupId && p.role === "sortedP");
  const nProduct = products.find((p) => p.id === form.toNProductId) || familyN;
  const pProduct = products.find((p) => p.id === form.toPProductId) || familyP;
  const onCreate = (np) => onProductsChange([...products, np]);

  const save = () => {
    const wo = workOrders.find((w) => w.id === form.workOrderId);
    const seconds = (Number(form.h) || 0) * 3600 + (Number(form.m) || 0) * 60 + (Number(form.s) || 0);
    const base = {
      ...entry,
      step: form.step,
      crew: form.crew,
      by: form.crew.join(" + "),
      workOrderId: form.workOrderId || "",
      workOrderNumber: wo?.number || "",
      seconds,
      description: form.description,
    };
    onSave(isProcess
      ? {
          ...base,
          inboundProductId: form.inboundProductId || "", outboundProductId: form.outboundProductId || "",
          inboundBoards: Number(form.inboundBoards) || 0, outboundBoards: Number(form.outboundBoards) || 0, wasteBoards: Number(form.wasteBoards) || 0,
          rawProductId: undefined, toNProductId: undefined, toPProductId: undefined,
          rawBoards: undefined, toN: undefined, toP: undefined, toMill: undefined, toWaste: undefined,
        }
      : {
          ...base,
          batchLabel: form.batchLabel || "Unlabeled batch",
          rawProductId: form.rawProductId || "", toNProductId: nProduct?.id || "", toPProductId: pProduct?.id || "",
          rawBoards: Number(form.rawBoards) || 0, toN: Number(form.toN) || 0, toP: Number(form.toP) || 0, toMill: Number(form.toMill) || 0, toWaste: Number(form.toWaste) || 0,
          inboundProductId: undefined, outboundProductId: undefined,
          inboundBoards: undefined, outboundBoards: undefined, wasteBoards: undefined,
        });
  };

  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-lg mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Edit work log entry</div>
          <CloseBtn onClose={onClose} />
        </div>

        <CrewSelect team={team} crew={form.crew} onChange={(crew) => set({ crew })} onAddMember={onAddTeamMember} />

        <div className="mt-3">
          <Field label="Which task is this?">
            <select style={{ ...inputStyle, marginTop: 8 }} value={form.step} onChange={(e) => setStep(e.target.value)}>
              {PROCESS_STEPS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </Field>
        </div>

        <div className="mt-3">
          <Field label="Which work order is this for?">
            <select style={{ ...inputStyle, marginTop: 8 }} value={form.workOrderId} onChange={(e) => set({ workOrderId: e.target.value })}>
              <option value="">— Not tied to a specific WO —</option>
              {pickableWorkOrders.map((w) => <option key={w.id} value={w.id}>{woPickLabel(w)}</option>)}
            </select>
          </Field>
        </div>

        {isProcess ? (
          <>
            <div className="mt-3">
              <Field label="Inbound stock">
                <SkuPicker products={products} value={form.inboundProductId} onChange={(id) => set({ inboundProductId: id })} onCreate={onCreate} placeholder="— Select what's going in —" />
              </Field>
            </div>
            <div className="mt-2">
              <Field label="Outbound stock (SKU produced)">
                <SkuPicker products={products} value={form.outboundProductId} onChange={(id) => set({ outboundProductId: id })} onCreate={onCreate} placeholder="— Select what's coming out —" />
              </Field>
            </div>
            <div className="grid grid-cols-3 gap-2 mt-2">
              <Field label="Inbound boards"><input type="number" style={inputStyle} value={form.inboundBoards} onChange={(e) => set({ inboundBoards: e.target.value })} /></Field>
              <Field label="Outbound boards"><input type="number" style={inputStyle} value={form.outboundBoards} onChange={(e) => set({ outboundBoards: e.target.value })} /></Field>
              <Field label="Waste"><input type="number" style={inputStyle} value={form.wasteBoards} onChange={(e) => set({ wasteBoards: e.target.value })} /></Field>
            </div>
          </>
        ) : (
          <>
            <div className="mt-3"><Field label="Batch label"><input style={inputStyle} value={form.batchLabel} onChange={(e) => set({ batchLabel: e.target.value })} /></Field></div>
            <div className="mt-2">
              <Field label="What was sorted?">
                <SkuPicker products={products} value={form.rawProductId} onChange={(id) => set({ rawProductId: id })} onCreate={onCreate} placeholder="— Select what's coming in —" newRole="raw" />
              </Field>
              <Field label="Raw boards"><input type="number" style={{ ...inputStyle, marginTop: 8 }} value={form.rawBoards} onChange={(e) => set({ rawBoards: e.target.value })} /></Field>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 mt-2">
              <div>
                <Field label="Sorted Clean">
                  <SkuPicker products={products} value={nProduct?.id || ""} onChange={(id) => set({ toNProductId: id })} onCreate={onCreate} placeholder="— Select destination —" newRole="sortedN" />
                </Field>
                <Field label={`→ ${nProduct?.sku || "boards"}`}><input type="number" style={{ ...inputStyle, marginTop: 8 }} value={form.toN} onChange={(e) => set({ toN: e.target.value })} /></Field>
              </div>
              <div>
                <Field label="Sorted Paint">
                  <SkuPicker products={products} value={pProduct?.id || ""} onChange={(id) => set({ toPProductId: id })} onCreate={onCreate} placeholder="— Select destination —" newRole="sortedP" />
                </Field>
                <Field label={`→ ${pProduct?.sku || "boards"}`}><input type="number" style={{ ...inputStyle, marginTop: 8 }} value={form.toP} onChange={(e) => set({ toP: e.target.value })} /></Field>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <Field label="→ Mill Stock"><input type="number" style={inputStyle} value={form.toMill} onChange={(e) => set({ toMill: e.target.value })} /></Field>
              <Field label="→ Waste"><input type="number" style={inputStyle} value={form.toWaste} onChange={(e) => set({ toWaste: e.target.value })} /></Field>
            </div>
          </>
        )}

        <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>Time on this batch</div>
          <div className="flex items-center gap-2">
            <input type="number" style={{ ...inputStyle, width: 60 }} value={form.h} onChange={(e) => set({ h: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>h</span>
            <input type="number" style={{ ...inputStyle, width: 60 }} value={form.m} onChange={(e) => set({ m: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>m</span>
            <input type="number" style={{ ...inputStyle, width: 60 }} value={form.s} onChange={(e) => set({ s: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>s</span>
          </div>
        </div>

        <div className="mt-3">
          <Field label="Description"><textarea style={{ ...inputStyle, minHeight: 60 }} value={form.description} onChange={(e) => set({ description: e.target.value })} /></Field>
        </div>

        <div className="flex gap-2 mt-4">
          <Btn kind="moss" onClick={save}><Check size={14} /> Save changes</Btn>
          <Btn onClick={onClose}><X size={14} /> Cancel</Btn>
        </div>
      </div>
    </div>
  );
}

function SortingTab({ products, onProductsChange, sortLog, onLogSort, onUpdateSort, onDeleteSort, team, whoWorking, setWhoWorking, onAddTeamMember, workOrders, units, onUnitsChange, jumpToUnitId, onBatchLogged, queuedSteps, runGrouped, purchaseOrders, fromClock }) {
  const millStock = products.find((p) => p.role === "millStock");
  const rawProducts = products.filter((p) => p.kind === "board" && p.role === "raw");

  // Anything typed here is kept on the device, so closing the app mid-batch
  // doesn't wipe the log. Cleared when the batch is actually submitted.
  const { saved, save, clear: clearDraft } = useDraft("gnws-draft-sorting");

  const [workOrderId, setWorkOrderId] = useState(saved.workOrderId || "");
  const [unitId, setUnitId] = useState(jumpToUnitId || saved.unitId || "");
  const [rawProductId, setRawProductId] = useState(saved.rawProductId || "");
  const [rawBoards, setRawBoards] = useState(saved.rawBoards || "");
  const [toN, setToN] = useState(saved.toN || "");
  const [toP, setToP] = useState(saved.toP || "");
  const [toMill, setToMill] = useState(saved.toMill || "");
  const [toWaste, setToWaste] = useState(saved.toWaste || "");
  const [description, setDescription] = useState(saved.description || "");
  const sw = useStopwatch(saved.clock);
  const [manualEdit, setManualEdit] = useState(false);
  const [manualHMS, setManualHMS] = useState({ h: "0", m: "0", s: "0" });

  const [editingEntry, setEditingEntry] = useState(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scanError, setScanError] = useState("");

  // Seeded from the open draft first, then from whoever the header already
  // had picked, so someone who set their name once doesn't set it again.
  const [logLimit, setLogLimit] = useState(15);
  const shownLogCount = sortLog.length;
  const [crew, setCrew] = useState(() => (saved.crew?.length ? saved.crew : whoWorking ? [whoWorking] : []));
  const setCrewSynced = (next) => { setCrew(next); setWhoWorking(next[0] || ""); };

  const rawProduct = products.find((p) => p.id === rawProductId);
  // Where the sorted boards land. These used to be derived purely from the
  // inbound SKU's size family, which meant sorting anything without a
  // pre-wired family silently credited nothing — the counts were logged but
  // no product's on-hand moved. They're explicit now, defaulted to the
  // family siblings when those exist so the common case still needs no
  // extra clicks.
  const [toNProductId, setToNProductId] = useState(saved.toNProductId || "");
  const [toPProductId, setToPProductId] = useState(saved.toPProductId || "");
  const familyN = products.find((p) => rawProduct?.groupId && p.groupId === rawProduct.groupId && p.role === "sortedN");
  const familyP = products.find((p) => rawProduct?.groupId && p.groupId === rawProduct.groupId && p.role === "sortedP");
  const nProduct = products.find((p) => p.id === toNProductId) || familyN;
  const pProduct = products.find((p) => p.id === toPProductId) || familyP;

  useEffect(() => {
    save({ workOrderId, unitId, rawProductId, rawBoards, toN, toP, toMill, toWaste, description, crew, toNProductId, toPProductId });
  }, [workOrderId, unitId, rawProductId, rawBoards, toN, toP, toMill, toWaste, description, crew, toNProductId, toPProductId]);

  // The clock is saved on every tick so a kill mid-batch loses at most a second.
  useEffect(() => { save({ clock: sw.snapshot }); }, [sw.running, sw.elapsed]);

  // Picking a different inbound SKU re-defaults the destinations to that
  // SKU's family; anything hand-picked stays put until then. Skipped on the
  // first render, which would otherwise wipe the destinations restored from
  // an open draft.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return; }
    setToNProductId(""); setToPProductId("");
  }, [rawProductId]);

  useEffect(() => { if (jumpToUnitId) setUnitId(jumpToUnitId); }, [jumpToUnitId]);

  // A scanned label's text is "<unit id> <boardCount>bd". We look the
  // unit up, then figure out which raw product it is — preferring the
  // unit's own productId (set for anything received through a PO after
  // the rename-proofing fix), falling back to matching its sizeLabel
  // text against a raw SKU for older units that predate that field.
  const handleScanned = (rawText) => {
    setScannerOpen(false);
    const scannedId = (rawText || "").trim().split(/\s+/)[0];
    const unit = units.find((u) => u.id === scannedId);
    if (!unit) {
      setScanError(`Scanned "${scannedId || rawText}" but couldn't find a matching received unit. Pick it manually below.`);
      return;
    }
    setScanError("");
    setUnitId(unit.id);
    let matched = unit.productId ? products.find((p) => p.id === unit.productId) : null;
    if (!matched && unit.sizeLabel) {
      matched = products.find((p) => p.kind === "board" && p.role === "raw" && sameSku(p.sku, unit.sizeLabel));
    }
    if (matched) setRawProductId(matched.id);
    setRawBoards(String(Number(unit.boardsRemaining) || ""));
  };


  const sumSorted = (Number(toN) || 0) + (Number(toP) || 0) + (Number(toMill) || 0) + (Number(toWaste) || 0);
  const rawIn = Number(rawBoards) || 0;
  const mismatch = rawIn > 0 && sumSorted !== rawIn;

  const openWorkOrders = workOrders.filter((w) => ACTIVE_WO_STATUSES.includes(w.status));
  const availableUnits = units.filter((u) => Number(u.boardsRemaining) > 0);
  const selectedUnit = units.find((u) => u.id === unitId);

  const applyManualTime = () => {
    const h = Number(manualHMS.h) || 0, m = Number(manualHMS.m) || 0, s = Number(manualHMS.s) || 0;
    sw.setManual(h * 3600 + m * 60 + s);
    setManualEdit(false);
  };

  const submit = () => {
    if (!rawIn || !crew.length || !rawProductId) return;
    const updates = products.map((p) => {
      if (p.id === rawProduct?.id) return { ...p, onHand: (Number(p.onHand) || 0) - rawIn };
      if (p.id === nProduct?.id) return { ...p, onHand: (Number(p.onHand) || 0) + (Number(toN) || 0) };
      if (p.id === pProduct?.id) return { ...p, onHand: (Number(p.onHand) || 0) + (Number(toP) || 0) };
      if (p.id === millStock?.id) return { ...p, onHand: (Number(p.onHand) || 0) + (Number(toMill) || 0) };
      return p;
    });
    const wo = workOrders.find((w) => w.id === workOrderId);
    const autoLabel = selectedUnit ? `${selectedUnit.sizeLabel} unit` : (rawProduct?.sku || "Batch");
    runGrouped(() => {
      onProductsChange(updates);
      if (unitId) {
        onUnitsChange(units.map((u) => u.id === unitId ? { ...u, boardsRemaining: Math.max(0, (Number(u.boardsRemaining) || 0) - rawIn) } : u));
      }
      onLogSort({
        id: uid(), date: today(), by: crew.join(" + "), crew, batchLabel: autoLabel,
        expectedBoards: selectedUnit ? Number(selectedUnit.boardsRemaining) || 0 : null,
        countVariance: selectedUnit ? rawIn - (Number(selectedUnit.boardsRemaining) || 0) : null,
        workOrderId: workOrderId || "", workOrderNumber: wo?.number || "",
        unitId: unitId || "", rawProductId,
        toNProductId: nProduct?.id || "", toPProductId: pProduct?.id || "",
        rawBoards: rawIn, toN: Number(toN) || 0, toP: Number(toP) || 0, toMill: Number(toMill) || 0, toWaste: Number(toWaste) || 0,
        description,
        seconds: sw.elapsed,
        startedAt: new Date().toISOString(),
      });
    });
    setWorkOrderId(""); setUnitId(""); setRawProductId(""); setRawBoards(""); setToN(""); setToP(""); setToMill(""); setToWaste(""); setDescription(""); setToNProductId(""); setToPProductId("");
    sw.reset();
    clearDraft();
    onBatchLogged?.();
  };

  return (
    <div className="max-w-2xl">
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Log a Sorting Batch</div>
        </div>
        {queuedSteps?.length > 0 && (
          <div className="mb-3 text-xs" style={{ fontFamily: MONO, color: C.faint }}>
            Up next: {queuedSteps.map((s) => PROCESS_STEPS.find((p) => p.id === s)?.label || s).join(", ")}
          </div>
        )}
        <RateTarget sortLog={sortLog} step="sorting" />
        <div className="mb-3 pb-3" style={{ borderBottom: `1px solid ${C.kraft}` }}>
          <CrewSelect team={team} crew={crew} onChange={setCrewSynced} onAddMember={onAddTeamMember} />
        </div>
        <p className="text-sm mb-3" style={{ color: C.faint }}>
          Pick the received unit you're breaking down, then split it into what it actually sorted into.
          Everything here is counted in <strong>boards</strong>.
        </p>

        <Btn kind="primary" onClick={() => { setScanError(""); setScannerOpen(true); }} big>
          <Tag size={16} /> Scan QR to start
        </Btn>
        {scanError && (
          <div className="mt-2 text-xs flex items-center gap-1" style={{ color: C.warn }}>
            <AlertTriangle size={12} /> {scanError}
          </div>
        )}
        <div className="my-3 text-xs" style={{ color: C.faint, fontFamily: MONO }}>— or fill in manually —</div>

        <Field label="Which received unit is this?">
          <select
            style={inputStyle} value={unitId}
            onChange={(e) => {
              const newUnitId = e.target.value;
              setUnitId(newUnitId);
              const unit = units.find((u) => u.id === newUnitId);
              if (unit) {
                let matched = unit.productId ? products.find((p) => p.id === unit.productId) : null;
                if (!matched && unit.sizeLabel) {
                  matched = products.find((p) => p.kind === "board" && p.role === "raw" && sameSku(p.sku, unit.sizeLabel));
                }
                if (matched) setRawProductId(matched.id);
                setRawBoards(String(Number(unit.boardsRemaining) || ""));
              }
            }}
          >
            <option value="">— Not tied to a specific unit —</option>
            {availableUnits.map((u) => (
              <option key={u.id} value={u.id}>
                {u.sizeLabel} · {purchaseOrders.find((po) => po.id === u.poId)?.number || "no PO"} · {u.boardsRemaining} boards left
              </option>
            ))}
          </select>
        </Field>
        {selectedUnit && (
          <div className="mt-1 text-xs" style={{ color: C.faint, fontFamily: MONO }}>Unit {selectedUnit.id} · received {selectedUnit.receivedDate}</div>
        )}

        <Field label="What are you sorting?" required>
          <SkuPicker
            products={products} value={rawProductId} onChange={setRawProductId}
            onCreate={(np) => onProductsChange([...products, np])}
            placeholder="— Select what's coming in —" newRole="raw"
          />
        </Field>
        <div className="text-xs mt-1" style={{ color: C.faint }}>Picking a unit above fills this in automatically — change it here if it's wrong. Any SKU can be sorted; create one on the spot if it doesn't exist yet.</div>

        <Field label="Which work order is this for?">
          <select style={{ ...inputStyle, marginTop: 8 }} value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)}>
            <option value="">— Not tied to a specific WO —</option>
            {openWorkOrders.map((w) => <option key={w.id} value={w.id}>{woPickLabel(w)}</option>)}
          </select>
        </Field>

        <Field label="Raw boards brought in — count them, don't trust the tag" required>
          <input type="number" style={{ ...inputStyle, marginTop: 8 }} value={rawBoards} onChange={(e) => setRawBoards(e.target.value)} />
        </Field>
        {selectedUnit && Number(rawBoards) > 0 && Number(rawBoards) !== Number(selectedUnit.boardsRemaining) && (
          /* Vendors miscount both ways. Whatever is typed here wins, and the
             difference is recorded on the batch so it can be taken back to
             them as an over or short shipment. */
          <div className="mt-1 text-xs flex items-start gap-1.5" style={{ color: C.warn, fontFamily: MONO }}>
            <AlertTriangle size={12} style={{ marginTop: 2, flexShrink: 0 }} />
            <span>
              Unit says {num(selectedUnit.boardsRemaining)} boards, you counted {num(rawBoards)} —
              {" "}{Number(rawBoards) > Number(selectedUnit.boardsRemaining) ? "over" : "short"} by
              {" "}{num(Math.abs(Number(rawBoards) - Number(selectedUnit.boardsRemaining)))}.
              Your count is what gets saved, and the difference is logged against the PO.
            </span>
          </div>
        )}

        <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 2 }}>What did it sort into?</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Field label="Sorted Clean">
                <SkuPicker
                  products={products} value={nProduct?.id || ""} onChange={setToNProductId}
                  onCreate={(np) => onProductsChange([...products, np])}
                  placeholder="— Select destination —" newRole="sortedN"
                />
              </Field>
              <Field label={`→ ${nProduct?.sku || "boards"}`}>
                <input type="number" style={{ ...inputStyle, marginTop: 8 }} value={toN} onChange={(e) => setToN(e.target.value)} />
              </Field>
            </div>
            <div>
              <Field label="Sorted Paint">
                <SkuPicker
                  products={products} value={pProduct?.id || ""} onChange={setToPProductId}
                  onCreate={(np) => onProductsChange([...products, np])}
                  placeholder="— Select destination —" newRole="sortedP"
                />
              </Field>
              <Field label={`→ ${pProduct?.sku || "boards"}`}>
                <input type="number" style={{ ...inputStyle, marginTop: 8 }} value={toP} onChange={(e) => setToP(e.target.value)} />
              </Field>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 mt-3">
            <Field label="→ Mill Stock boards (slush)"><input type="number" style={inputStyle} value={toMill} onChange={(e) => setToMill(e.target.value)} /></Field>
            <Field label="→ Waste boards"><input type="number" style={inputStyle} value={toWaste} onChange={(e) => setToWaste(e.target.value)} /></Field>
          </div>
          {((Number(toN) > 0 && !nProduct) || (Number(toP) > 0 && !pProduct)) && (
            <div className="mt-2 text-xs flex items-center gap-1" style={{ color: C.warn, fontFamily: MONO }}>
              <AlertTriangle size={12} /> Pick a destination SKU for those boards, or they won't be added to any inventory.
            </div>
          )}
        </div>

        {mismatch && (
          <div className="mt-2 text-xs flex items-center gap-1" style={{ color: C.warn, fontFamily: MONO }}>
            <AlertTriangle size={12} /> Sorted total ({num(sumSorted)}) doesn't match raw brought in ({num(rawIn)}) — that's OK if some is still in process, just double check.
          </div>
        )}

        <Field label="Description">
          <textarea style={{ ...inputStyle, marginTop: 8, minHeight: 60 }} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Anything worth noting about this batch…" />
        </Field>

        <div className="mt-4 pt-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5" style={{ fontWeight: 700, fontSize: 13 }}>
              <Timer size={15} style={{ color: C.faint }} /> Time on this batch
            </div>
            <div style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800, color: sw.running ? C.moss : C.ink }}>{fmtDuration(sw.elapsed)}</div>
          </div>
          {fromClock && <div className="mb-2 text-xs" style={{ color: C.faint }}>From the work clock. Fix it here if it's off.</div>}
          <div className="flex gap-2">
            {!fromClock && (!sw.running ? (
              <Btn kind="moss" onClick={sw.start}><Play size={13} /> {sw.elapsed > 0 ? "Resume" : "Start"}</Btn>
            ) : (
              <Btn kind="ghost" onClick={sw.pause}><Pause size={13} /> Pause</Btn>
            ))}
            <Btn onClick={() => { setManualEdit(!manualEdit); const s = sw.elapsed; setManualHMS({ h: String(Math.floor(s / 3600)), m: String(Math.floor((s % 3600) / 60)), s: String(s % 60) }); }}>
              <Clock size={13} /> Edit time
            </Btn>
            {!fromClock && <Btn onClick={sw.reset}><RefreshCw size={13} /> Reset</Btn>}
          </div>
          {manualEdit && (
            <div className="mt-2 flex items-center gap-2">
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.h} onChange={(e) => setManualHMS({ ...manualHMS, h: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>h</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.m} onChange={(e) => setManualHMS({ ...manualHMS, m: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>m</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.s} onChange={(e) => setManualHMS({ ...manualHMS, s: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>s</span>
              <Btn kind="primary" onClick={applyManualTime}><Check size={13} /> Set</Btn>
            </div>
          )}
        </div>

        <div className="mt-4">
          <Btn kind="primary" onClick={submit} disabled={!rawIn || !crew.length || !rawProductId} big>
            <Check size={16} /> Log this batch
          </Btn>
          {!rawProductId && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick a raw size above first.</div>}
          {!crew.length && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick your name above first.</div>}
        </div>
      </div>

      <div className="rounded-sm p-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <div style={{ fontWeight: 800, fontSize: 15 }}>Recent Sorting Log</div>
          <div className="text-xs" style={{ color: C.faint, fontFamily: MONO }}>
            {sortLog.length} logged
          </div>
        </div>
        <div className="text-xs mb-2" style={{ color: C.faint }}>
          Newest first. Anyone can edit or delete a logged entry below.
        </div>
        {sortLog.length === 0 ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Nothing logged yet.</div>
        ) : (
          <div className="space-y-2">
            {sortLog.slice().sort(byNewest).slice(0, logLimit).map((s) => {
              const entryRaw = resolveRawProduct(s, products);
              const entryN = products.find((p) => p.groupId === entryRaw?.groupId && p.role === "sortedN");
              const entryP = products.find((p) => p.groupId === entryRaw?.groupId && p.role === "sortedP");
              return (
                <div key={s.id} className="px-3 py-2 rounded-sm text-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                  <div className="flex justify-between items-start gap-2">
                    <span style={{ fontWeight: 700 }}>{s.batchLabel}{s.workOrderNumber ? ` · ${s.workOrderNumber}` : ""}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{s.date} · {s.by}</span>
                      <button onClick={() => setEditingEntry(s)} title="Edit" className="opacity-50 hover:opacity-100"><Pencil size={13} /></button>
                      <button onClick={() => onDeleteSort(s)} title="Delete" className="opacity-50 hover:opacity-100"><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint, marginTop: 2 }}>
                    {num(s.rawBoards)} bd → {num(s.toN)} {entryN?.sku || "?"} · {num(s.toP)} {entryP?.sku || "?"} · {num(s.toMill)} mill · {num(s.toWaste)} waste
                    {s.seconds ? ` · ${fmtDuration(s.seconds)}` : ""}
                  </div>
                  {s.description && <div style={{ fontSize: 12, marginTop: 4 }}>{s.description}</div>}
                </div>
              );
            })}
          </div>
        )}
        {logLimit < shownLogCount && (
          <button
            onClick={() => setLogLimit(shownLogCount)}
            className="mt-3 w-full py-2 rounded-sm text-xs"
            style={{ fontFamily: MONO, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            Show all {shownLogCount} entries
          </button>
        )}
      </div>
      {scannerOpen && (
        <QRScannerModal onClose={() => setScannerOpen(false)} onDecoded={handleScanned} />
      )}
      {editingEntry && (
        <EditLogModal
          entry={editingEntry} products={products} workOrders={workOrders}
          team={team} onAddTeamMember={onAddTeamMember} onProductsChange={onProductsChange}
          onSave={(updated) => { onUpdateSort(editingEntry, updated); setEditingEntry(null); }}
          onClose={() => setEditingEntry(null)}
        />
      )}
    </div>
  );
}

// Generalized log page shared by every process step except Sort (which
// keeps its own dedicated N/P-split form above). Each step consumes some
// inbound board stock and produces a work-in-process (WIP) SKU — pick an
// existing one or create a new one inline. Pack/Ship allow picking any
// wood product as outbound (not just WIP) since they may target a
// finished, sellable SKU rather than another intermediate stage.
function ProcessLogTab({ step, products, onProductsChange, sortLog, onLogSort, onUpdateSort, onDeleteSort, team, whoWorking, setWhoWorking, onAddTeamMember, workOrders, onBatchLogged, queuedSteps, runGrouped, fromClock }) {
  const [editingEntry, setEditingEntry] = useState(null);
  const stepDef = PROCESS_STEPS.find((s) => s.id === step);
  const { saved: draft0 } = useDraft(`gnws-draft-${step}`);
  const [inboundProductId, setInboundProductId] = useState(draft0.inboundProductId || "");
  const [inboundBoards, setInboundBoards] = useState(draft0.inboundBoards || "");
  const [outboundProductId, setOutboundProductId] = useState(draft0.outboundProductId || "");
  const [outboundBoards, setOutboundBoards] = useState(draft0.outboundBoards || "");
  const [wasteBoards, setWasteBoards] = useState(draft0.wasteBoards || "");
  const [workOrderId, setWorkOrderId] = useState(draft0.workOrderId || "");
  const [description, setDescription] = useState(draft0.description || "");
  const sw = useStopwatch(draft0.clock);
  const [manualEdit, setManualEdit] = useState(false);
  const [manualHMS, setManualHMS] = useState({ h: "0", m: "0", s: "0" });


  const inboundProduct = products.find((p) => p.id === inboundProductId);
  const outboundProduct = products.find((p) => p.id === outboundProductId);

  const applyManualTime = () => {
    const h = Number(manualHMS.h) || 0, m = Number(manualHMS.m) || 0, s = Number(manualHMS.s) || 0;
    sw.setManual(h * 3600 + m * 60 + s);
    setManualEdit(false);
  };

  const inBoards = Number(inboundBoards) || 0;
  const outBoards = Number(outboundBoards) || 0;
  const wasteN = Number(wasteBoards) || 0;
  const [logLimit, setLogLimit] = useState(15);
  // Same device-side draft the sorting form uses, keyed per step, so a screen
  // lock mid-entry loses nothing.
  const { save: saveDraft, clear: clearDraft } = useDraft(`gnws-draft-${step}`);
  const [crew, setCrew] = useState(() => (draft0.crew?.length ? draft0.crew : whoWorking ? [whoWorking] : []));
  const setCrewSynced = (next) => { setCrew(next); setWhoWorking(next[0] || ""); };
  useEffect(() => {
    saveDraft({ inboundProductId, inboundBoards, outboundProductId, outboundBoards,
                wasteBoards, workOrderId, description, crew });
  }, [inboundProductId, inboundBoards, outboundProductId, outboundBoards,
      wasteBoards, workOrderId, description, crew]);
  useEffect(() => { saveDraft({ clock: sw.snapshot }); }, [sw.running, sw.elapsed]);
  const canSubmit = inBoards > 0 && crew.length > 0 && inboundProductId && outboundProductId;
  const openWorkOrders = workOrders.filter((w) => ACTIVE_WO_STATUSES.includes(w.status));
  const stepEntries = sortLog.filter((s) => s.step === step);
  const shownLogCount = stepEntries.length;

  const submit = () => {
    if (!canSubmit) return;
    const wo = workOrders.find((w) => w.id === workOrderId);
    runGrouped(() => {
      onProductsChange(products.map((p) => {
        if (p.id === inboundProductId) return { ...p, onHand: (Number(p.onHand) || 0) - inBoards };
        if (p.id === outboundProductId) return { ...p, onHand: (Number(p.onHand) || 0) + outBoards };
        return p;
      }));
      onLogSort({
        id: uid(), date: today(), by: crew.join(" + "), crew,
        batchLabel: `${stepDef?.label || step} — ${inboundProduct?.sku || "?"} → ${outboundProduct?.sku || "?"}`,
        step,
        workOrderId: workOrderId || "", workOrderNumber: wo?.number || "",
        inboundProductId, inboundBoards: inBoards,
        outboundProductId, outboundBoards: outBoards,
        wasteBoards: wasteN,
        description,
        seconds: sw.elapsed,
        startedAt: new Date().toISOString(),
      });
    });
    setInboundProductId(""); setInboundBoards(""); setOutboundProductId(""); setOutboundBoards(""); setWasteBoards(""); setWorkOrderId(""); setDescription("");
    sw.reset();
    clearDraft();
    onBatchLogged?.();
  };

  return (
    <div className="max-w-2xl">
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 16 }}>Log — {stepDef?.label || step}</div>
        </div>
        {queuedSteps?.length > 0 && (
          <div className="mb-3 text-xs" style={{ fontFamily: MONO, color: C.faint }}>
            Up next: {queuedSteps.map((s) => PROCESS_STEPS.find((p) => p.id === s)?.label || s).join(", ")}
          </div>
        )}
        <RateTarget sortLog={sortLog} step={step} />

        <Field label="Who's working on this" required>
          <CrewSelect team={team} crew={crew} onChange={setCrewSynced} onAddMember={onAddTeamMember} />
        </Field>

        <div className="mt-3">
          <Field label="Inbound stock" required>
            <SkuPicker
              products={products} value={inboundProductId} onChange={setInboundProductId}
              onCreate={(np) => onProductsChange([...products, np])}
              placeholder="— Select what's going in —"
            />
          </Field>
          <Field label="Inbound boards" required><input type="number" style={{ ...inputStyle, marginTop: 8 }} value={inboundBoards} onChange={(e) => setInboundBoards(e.target.value)} /></Field>
        </div>

        <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <Field label="Outbound stock (SKU produced)" required>
            <SkuPicker
              products={products} value={outboundProductId} onChange={setOutboundProductId}
              onCreate={(np) => onProductsChange([...products, np])}
              placeholder="— Select what's coming out —"
            />
          </Field>
          <div className="grid grid-cols-2 gap-3 mt-2">
            <Field label="Outbound boards" required><input type="number" style={inputStyle} value={outboundBoards} onChange={(e) => setOutboundBoards(e.target.value)} /></Field>
            <Field label="Waste boards"><input type="number" style={inputStyle} value={wasteBoards} onChange={(e) => setWasteBoards(e.target.value)} /></Field>
          </div>
        </div>

        <Field label="Which work order is this for?">
          <select style={{ ...inputStyle, marginTop: 8 }} value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)}>
            <option value="">— Not tied to a specific WO —</option>
            {openWorkOrders.map((w) => <option key={w.id} value={w.id}>{woPickLabel(w)}</option>)}
          </select>
        </Field>

        <Field label="Description">
          <textarea style={{ ...inputStyle, marginTop: 8, minHeight: 60 }} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Anything worth noting about this batch…" />
        </Field>

        <div className="mt-4 pt-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5" style={{ fontWeight: 700, fontSize: 13 }}>
              <Timer size={15} style={{ color: C.faint }} /> Time on this batch
            </div>
            <div style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800, color: sw.running ? C.moss : C.ink }}>{fmtDuration(sw.elapsed)}</div>
          </div>
          {fromClock && <div className="mb-2 text-xs" style={{ color: C.faint }}>From the work clock. Fix it here if it's off.</div>}
          <div className="flex gap-2">
            {!fromClock && (!sw.running ? (
              <Btn kind="moss" onClick={sw.start}><Play size={13} /> {sw.elapsed > 0 ? "Resume" : "Start"}</Btn>
            ) : (
              <Btn kind="ghost" onClick={sw.pause}><Pause size={13} /> Pause</Btn>
            ))}
            <Btn onClick={() => { setManualEdit(!manualEdit); const s = sw.elapsed; setManualHMS({ h: String(Math.floor(s / 3600)), m: String(Math.floor((s % 3600) / 60)), s: String(s % 60) }); }}>
              <Clock size={13} /> Edit time
            </Btn>
            {!fromClock && <Btn onClick={sw.reset}><RefreshCw size={13} /> Reset</Btn>}
          </div>
          {manualEdit && (
            <div className="mt-2 flex items-center gap-2">
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.h} onChange={(e) => setManualHMS({ ...manualHMS, h: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>h</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.m} onChange={(e) => setManualHMS({ ...manualHMS, m: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>m</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.s} onChange={(e) => setManualHMS({ ...manualHMS, s: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>s</span>
              <Btn kind="primary" onClick={applyManualTime}><Check size={13} /> Set</Btn>
            </div>
          )}
        </div>

        <div className="mt-4">
          <Btn kind="primary" onClick={submit} disabled={!canSubmit} big>
            <Check size={16} /> Log this batch
          </Btn>
          {!inboundProductId && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick inbound stock above first.</div>}
          {!outboundProductId && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick or create an outbound SKU above first.</div>}
          {!crew.length && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick your name above first.</div>}
        </div>
      </div>

      <div className="rounded-sm p-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 10 }}>Recent {stepDef?.label || step} Log</div>
        {stepEntries.length === 0 ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Nothing logged yet.</div>
        ) : (
          <div className="space-y-2">
            {stepEntries.slice().sort(byNewest).slice(0, logLimit).map((s) => {
              const inP = products.find((p) => p.id === s.inboundProductId);
              const outP = products.find((p) => p.id === s.outboundProductId);
              return (
                <div key={s.id} className="px-3 py-2 rounded-sm text-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                  <div className="flex justify-between items-start gap-2">
                    <span style={{ fontWeight: 700 }}>{inP?.sku || "?"} → {outP?.sku || "?"}{s.workOrderNumber ? ` · ${s.workOrderNumber}` : ""}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{s.date} · {s.by}</span>
                      <button onClick={() => setEditingEntry(s)} title="Edit" className="opacity-50 hover:opacity-100"><Pencil size={13} /></button>
                      <button onClick={() => onDeleteSort(s)} title="Delete" className="opacity-50 hover:opacity-100"><Trash2 size={13} /></button>
                    </div>
                  </div>
                  <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint, marginTop: 2 }}>
                    {num(s.inboundBoards)} bd in → {num(s.outboundBoards)} out · {num(s.wasteBoards)} waste
                    {s.seconds ? ` · ${fmtDuration(s.seconds)}` : ""}
                  </div>
                  {s.description && <div style={{ fontSize: 12, marginTop: 4 }}>{s.description}</div>}
                </div>
              );
            })}
          </div>
        )}
        {logLimit < shownLogCount && (
          <button
            onClick={() => setLogLimit(shownLogCount)}
            className="mt-3 w-full py-2 rounded-sm text-xs"
            style={{ fontFamily: MONO, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            Show all {shownLogCount} entries
          </button>
        )}
      </div>
      {editingEntry && (
        <EditLogModal
          entry={editingEntry} products={products} workOrders={workOrders}
          team={team} onAddTeamMember={onAddTeamMember} onProductsChange={onProductsChange}
          onSave={(updated) => { onUpdateSort(editingEntry, updated); setEditingEntry(null); }}
          onClose={() => setEditingEntry(null)}
        />
      )}
    </div>
  );
}

/* ---------------- Ship log ----------------
   Shipping is a counting job, not a conversion job: you walk the truck
   and tally what physically goes on it, SKU by SKU, usually on a phone
   with one hand. The generalized ProcessLogTab (one inbound SKU -> one
   outbound SKU, typed board counts) doesn't describe that at all, which
   is why Ship read as nonsense there. It gets its own page instead: a
   tap-to-count tally that draws stock down as it goes and, when the load
   is tied to a work order, counts each SKU against what that order
   actually calls for. -------------------------------------------- */

// Is there a real conversion path between two units on this product?
// convertViaGraph returns the quantity UNCONVERTED when there isn't one,
// so anything that shows a converted number has to ask this first —
// otherwise 20 SF renders as "20 boxes" and nobody can tell.
function unitReaches(product, fromUnit, toUnit) {
  if (fromUnit === toUnit) return true;
  const graph = buildUnitGraph(product);
  const visited = new Set([fromUnit]);
  const queue = [fromUnit];
  while (queue.length) {
    const node = queue.shift();
    if (node === toUnit) return true;
    for (const next in (graph[node] || {})) {
      if (!visited.has(next)) { visited.add(next); queue.push(next); }
    }
  }
  return false;
}

function ShipLogTab({ products, onProductsChange, sortLog, onLogSort, onDeleteSort, team, whoWorking, setWhoWorking, onAddTeamMember, workOrders, onBatchLogged, runGrouped, fromClock }) {
  const { saved: draft0, save: saveDraft, clear: clearDraft } = useDraft("gnws-draft-ship");
  const [workOrderId, setWorkOrderId] = useState(draft0.workOrderId || "");
  // [{ productId, unit, count }] — unit is what a tap means for that row.
  const [rows, setRows] = useState(draft0.rows || []);
  const [description, setDescription] = useState(draft0.description || "");
  const [crew, setCrew] = useState(() => (draft0.crew?.length ? draft0.crew : whoWorking ? [whoWorking] : []));
  const [logLimit, setLogLimit] = useState(15);
  const sw = useStopwatch(draft0.timer);
  const [manualEdit, setManualEdit] = useState(false);
  const [manualHMS, setManualHMS] = useState({ h: "0", m: "0", s: "0" });

  const setCrewSynced = (next) => { setCrew(next); setWhoWorking(next[0] || ""); };
  useEffect(() => { saveDraft({ workOrderId, rows, description, crew }); }, [workOrderId, rows, description, crew]);

  const openWorkOrders = workOrders.filter((w) => ACTIVE_WO_STATUSES.includes(w.status));
  const wo = workOrders.find((w) => w.id === workOrderId);
  const productOf = (id) => products.find((p) => p.id === id);

  // A tap should move stock by a real amount, so a row counts in a unit
  // that actually converts to the unit onHand is kept in. Anything that
  // doesn't convert falls back to the stock unit itself.
  const unitsForRow = (p) => {
    const canonical = canonicalUnitFor(p);
    return unitsFor(p).filter((u) => unitReaches(p, canonical, u));
  };
  // Count in whatever unit Inventory leads with for that SKU — pallets for
  // raw/sorted stock, boxes for milled goods — so the tally and the shelf
  // never disagree about what one tap means.
  const preferredUnit = (p) => {
    const avail = unitsForRow(p);
    return defaultUnitsFor(p).find((u) => avail.includes(u))
      || ["box", "pallet", "plank", "board"].find((u) => avail.includes(u))
      || canonicalUnitFor(p);
  };

  const addRow = (p) => {
    if (!p || rows.some((r) => r.productId === p.id)) return;
    setRows((prev) => [...prev, { productId: p.id, unit: preferredUnit(p), count: 0 }]);
  };
  const bump = (productId, by) =>
    setRows((prev) => prev.map((r) => (r.productId === productId ? { ...r, count: Math.max(0, (Number(r.count) || 0) + by) } : r)));
  const setRowUnit = (productId, unit) =>
    setRows((prev) => prev.map((r) => (r.productId === productId ? { ...r, unit } : r)));
  const removeRow = (productId) => setRows((prev) => prev.filter((r) => r.productId !== productId));

  // Pull this order's SKUs onto the board so the truck can be counted
  // without hunting for each one in a picker.
  const loadFromWorkOrder = () => {
    if (!wo) return;
    const next = [...rows];
    (wo.lines || []).forEach((l) => {
      const p = productOf(l.productId);
      if (!p || isService(p) || next.some((r) => r.productId === p.id)) return;
      next.push({ productId: p.id, unit: preferredUnit(p), count: 0 });
    });
    setRows(next);
  };

  // What the order calls for, in the unit this row is being counted in —
  // only when the product can actually make that conversion.
  const targetFor = (row) => {
    const p = productOf(row.productId);
    if (!p || !wo) return null;
    const line = (wo.lines || []).find((l) => l.productId === row.productId);
    const sf = Number(line?.qtySF) || 0;
    if (!sf || !unitReaches(p, "sf", row.unit)) return null;
    return convertQty(p, sf, "sf", row.unit);
  };

  const applyManualTime = () => {
    const h = Number(manualHMS.h) || 0, m = Number(manualHMS.m) || 0, s = Number(manualHMS.s) || 0;
    sw.setManual(h * 3600 + m * 60 + s);
    setManualEdit(false);
  };

  const counted = rows.reduce((s, r) => s + (Number(r.count) || 0), 0);
  const canSubmit = crew.length > 0 && counted > 0;
  const shipEntries = sortLog.filter((s) => s.step === "ship");

  const submit = () => {
    if (!canSubmit) return;
    const tallies = rows
      .filter((r) => (Number(r.count) || 0) > 0)
      .map((r) => {
        const p = productOf(r.productId);
        const canonical = p ? canonicalUnitFor(p) : "board";
        return {
          productId: r.productId,
          sku: p?.sku || "?",
          count: Number(r.count) || 0,
          unit: r.unit,
          // Stock moves in the product's own unit; store it so a delete
          // can put back exactly what was taken.
          stockQty: p ? convertQty(p, Number(r.count) || 0, r.unit, canonical) : 0,
          stockUnit: canonical,
        };
      });
    runGrouped(() => {
      const byId = Object.fromEntries(tallies.map((t) => [t.productId, t.stockQty]));
      onProductsChange(products.map((p) => (byId[p.id] ? { ...p, onHand: (Number(p.onHand) || 0) - byId[p.id] } : p)));
      onLogSort({
        id: uid(), date: today(), by: crew.join(" + "), crew,
        step: "ship",
        batchLabel: `Ship${wo ? ` — ${wo.number}` : ""}`,
        workOrderId: workOrderId || "", workOrderNumber: wo?.number || "",
        tallies,
        // Reports read throughput off inboundBoards; without it a shipping
        // run would time itself and then not show up in any rate table.
        inboundBoards: tallies.reduce((s, t) => s + t.stockQty, 0),
        description,
        seconds: sw.elapsed,
        startedAt: new Date().toISOString(),
      });
    });
    setRows([]); setWorkOrderId(""); setDescription("");
    sw.reset();
    clearDraft();
    onBatchLogged?.();
  };

  return (
    <div className="max-w-2xl">
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center gap-2 mb-3">
          <Truck size={17} style={{ color: C.faint }} />
          <div style={{ fontWeight: 800, fontSize: 16 }}>Ship — count the load</div>
        </div>

        <Field label="Who's loading" required>
          <CrewSelect team={team} crew={crew} onChange={setCrewSynced} onAddMember={onAddTeamMember} />
        </Field>

        <Field label="Which work order is this truck for?">
          <select style={{ ...inputStyle, marginTop: 8 }} value={workOrderId} onChange={(e) => setWorkOrderId(e.target.value)}>
            <option value="">— Not tied to a specific WO —</option>
            {openWorkOrders.map((w) => <option key={w.id} value={w.id}>{woPickLabel(w)}</option>)}
          </select>
        </Field>
        {wo && (wo.lines || []).length > 0 && (
          <div className="mt-2">
            <Btn onClick={loadFromWorkOrder}><Plus size={13} /> Load this order's SKUs</Btn>
          </div>
        )}

        {/* ---- the tally board ---- */}
        <div className="mt-4 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="flex items-center justify-between mb-2">
            <div style={{ fontWeight: 700, fontSize: 13 }}>Tally</div>
            <div style={{ fontFamily: MONO, fontSize: 13, color: C.faint }}>{num(counted)} counted</div>
          </div>

          {rows.length === 0 ? (
            <div className="text-sm text-center py-4" style={{ color: C.faint }}>
              Add the SKUs on this truck, then tap each one as it loads.
            </div>
          ) : (
            <div className="space-y-2">
              {rows.map((r) => {
                const p = productOf(r.productId);
                const target = targetFor(r);
                const units = p ? unitsForRow(p) : [];
                const over = target != null && r.count > target;
                return (
                  <div key={r.productId} className="rounded-sm" style={{ background: C.paper, border: `1px solid ${over ? C.warn : C.kraft}` }}>
                    <div className="flex items-stretch">
                      {/* whole left side is the tap target */}
                      <button
                        onClick={() => bump(r.productId, 1)}
                        className="flex-1 text-left px-3 py-3 active:opacity-70"
                        style={{ minHeight: 62 }}
                      >
                        <div style={{ fontWeight: 800, fontSize: 15 }}>{p?.sku || "?"}</div>
                        <div style={{ fontFamily: MONO, fontSize: 11, color: over ? C.warn : C.faint, marginTop: 2 }}>
                          {target != null
                            ? `${num(r.count)} of ${num(target)} ${unitLabel(r.unit)}${over ? " — over" : ""}`
                            : `${unitLabel(r.unit)} · tap to add`}
                        </div>
                      </button>
                      <div className="flex items-center gap-2 pr-2">
                        <div style={{ fontFamily: MONO, fontSize: 30, fontWeight: 800, minWidth: 54, textAlign: "right", color: over ? C.warn : C.ink }}>
                          {num(r.count)}
                        </div>
                        <button
                          onClick={() => bump(r.productId, -1)}
                          className="rounded-sm"
                          style={{ width: 40, height: 40, border: `1px solid ${C.kraftDark}`, background: "#fff", fontFamily: MONO, fontSize: 20, fontWeight: 800, lineHeight: 1 }}
                          title="Undo one"
                        >−</button>
                      </div>
                    </div>
                    <div className="flex items-center justify-between px-3 pb-2 pt-1" style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <select
                        value={r.unit} onChange={(e) => setRowUnit(r.productId, e.target.value)}
                        style={{ ...inputStyle, padding: "3px 6px", fontSize: 11, width: "auto" }}
                      >
                        {units.map((u) => <option key={u} value={u}>{unitLabel(u)}</option>)}
                      </select>
                      <button onClick={() => removeRow(r.productId)} className="opacity-50 hover:opacity-100" title="Remove from tally">
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="mt-3">
            <Field label="Add a SKU to the tally">
              <SkuPicker
                products={products} value="" onChange={(id) => addRow(productOf(id))}
                onCreate={(np) => { onProductsChange([...products, np]); addRow(np); }}
                placeholder="— Add SKU —"
              />
            </Field>
          </div>
        </div>

        <Field label="Notes">
          <textarea style={{ ...inputStyle, marginTop: 8, minHeight: 50 }} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Seal number, carrier, anything odd about the load…" />
        </Field>

        <div className="mt-4 pt-4" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5" style={{ fontWeight: 700, fontSize: 13 }}>
              <Timer size={15} style={{ color: C.faint }} /> Time loading
            </div>
            <div style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800, color: sw.running ? C.moss : C.ink }}>{fmtDuration(sw.elapsed)}</div>
          </div>
          {fromClock && <div className="mb-2 text-xs" style={{ color: C.faint }}>From the work clock. Fix it here if it's off.</div>}
          <div className="flex gap-2">
            {!fromClock && (!sw.running ? (
              <Btn kind="moss" onClick={sw.start}><Play size={13} /> {sw.elapsed > 0 ? "Resume" : "Start"}</Btn>
            ) : (
              <Btn kind="ghost" onClick={sw.pause}><Pause size={13} /> Pause</Btn>
            ))}
            <Btn onClick={() => { setManualEdit(!manualEdit); const s = sw.elapsed; setManualHMS({ h: String(Math.floor(s / 3600)), m: String(Math.floor((s % 3600) / 60)), s: String(s % 60) }); }}>
              <Clock size={13} /> Edit time
            </Btn>
            {!fromClock && <Btn onClick={sw.reset}><RefreshCw size={13} /> Reset</Btn>}
          </div>
          {manualEdit && (
            <div className="mt-2 flex items-center gap-2">
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.h} onChange={(e) => setManualHMS({ ...manualHMS, h: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>h</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.m} onChange={(e) => setManualHMS({ ...manualHMS, m: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>m</span>
              <input type="number" style={{ ...inputStyle, width: 60 }} value={manualHMS.s} onChange={(e) => setManualHMS({ ...manualHMS, s: e.target.value })} /><span style={{ fontFamily: MONO, fontSize: 12 }}>s</span>
              <Btn kind="primary" onClick={applyManualTime}><Check size={13} /> Set</Btn>
            </div>
          )}
        </div>

        <div className="mt-4">
          <Btn kind="primary" onClick={submit} disabled={!canSubmit} big>
            <Check size={16} /> Log this load ({num(counted)})
          </Btn>
          {!crew.length && <div className="mt-2 text-xs" style={{ color: C.warn }}>Pick your name above first.</div>}
          {!counted && <div className="mt-2 text-xs" style={{ color: C.warn }}>Nothing counted yet.</div>}
        </div>
      </div>

      <div className="rounded-sm p-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 10 }}>Recent Ship Log</div>
        {shipEntries.length === 0 ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Nothing shipped yet.</div>
        ) : (
          <div className="space-y-2">
            {shipEntries.slice().sort(byNewest).slice(0, logLimit).map((s) => (
              <div key={s.id} className="px-3 py-2 rounded-sm text-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                <div className="flex justify-between items-start gap-2">
                  <span style={{ fontWeight: 700 }}>{s.workOrderNumber || "No work order"}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{s.date} · {s.by}</span>
                    <button onClick={() => onDeleteSort(s)} title="Delete" className="opacity-50 hover:opacity-100"><Trash2 size={13} /></button>
                  </div>
                </div>
                <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint, marginTop: 2 }}>
                  {(s.tallies || []).map((t) => `${t.sku} ${num(t.count)}${t.unit ? ` ${unitLabel(t.unit)}` : ""}`).join(" · ") || "—"}
                  {s.seconds ? ` · ${fmtDuration(s.seconds)}` : ""}
                </div>
                {s.description && <div style={{ fontSize: 12, marginTop: 4 }}>{s.description}</div>}
              </div>
            ))}
          </div>
        )}
        {logLimit < shipEntries.length && (
          <button
            onClick={() => setLogLimit(shipEntries.length)}
            className="mt-3 w-full py-2 rounded-sm text-xs"
            style={{ fontFamily: MONO, color: C.ink, border: `1px solid ${C.kraftDark}` }}
          >
            Show all {shipEntries.length} entries
          </button>
        )}
      </div>
    </div>
  );
}

/* ---------------- Time clock ----------------
   Separate from the per-batch stopwatches on the Work pages. Those
   measure how long a specific job took; this measures who was on the
   clock, which is what payroll runs off.

   A shift is one record: clock-in, optional breaks, clock-out. An open
   shift (clockOut === null) is someone currently on the clock, so
   "who's working right now" is just a filter, not separate state. Break
   time is subtracted from the paid total.

   Everything is editable after the fact — people forget to clock out,
   and a timesheet nobody can correct gets abandoned within a week. */

const shiftBreakSeconds = (shift, now) =>
  (shift.breaks || []).reduce((sum, b) => {
    if (!b.start) return sum;
    const end = b.end ? new Date(b.end).getTime() : (b.end === null && !shift.clockOut ? now : new Date(b.start).getTime());
    return sum + Math.max(0, (end - new Date(b.start).getTime()) / 1000);
  }, 0);

// Paid seconds = wall time on the clock minus break time. An open shift
// counts up to `now` so the running total ticks live.
// Lunch: 30 minutes come off any shift over 5 hours once it's clocked
// out. Breaks already logged on the shift count toward it, so someone who
// tapped Start break for lunch isn't docked twice. Only shifts marked
// autoLunch (everything clocked in since this started) get it, so weeks
// already paid don't change. The timesheet can turn it off for a shift
// someone worked straight through.
const LUNCH_SEC = 30 * 60;
const LUNCH_AFTER_SEC = 5 * 3600;
const shiftLunchSeconds = (shift, now = Date.now()) => {
  if (!shift.autoLunch || shift.noLunch || !shift.clockIn || !shift.clockOut) return 0;
  const brk = shiftBreakSeconds(shift, now);
  const worked = (new Date(shift.clockOut).getTime() - new Date(shift.clockIn).getTime()) / 1000 - brk;
  if (worked <= LUNCH_AFTER_SEC) return 0;
  return Math.max(0, LUNCH_SEC - brk);
};
const shiftSeconds = (shift, now = Date.now()) => {
  if (!shift.clockIn) return 0;
  const start = new Date(shift.clockIn).getTime();
  const end = shift.clockOut ? new Date(shift.clockOut).getTime() : now;
  return Math.max(0, (end - start) / 1000 - shiftBreakSeconds(shift, now) - shiftLunchSeconds(shift, now));
};

const openBreak = (shift) => (shift.breaks || []).find((b) => b.start && !b.end) || null;
const isOnBreak = (shift) => !!openBreak(shift);

const localDay = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtClock = (iso) =>
  iso ? new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "—";

// <input type="datetime-local"> wants local time with no zone suffix,
// so we can't just slice an ISO string (that would show UTC).
const toLocalInput = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const fromLocalInput = (v) => (v ? new Date(v).toISOString() : null);

// Monday-start week containing `dayStr`.
const weekStart = (dayStr) => {
  const d = new Date(`${dayStr}T12:00:00`);
  const dow = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - dow);
  return localDay(d.toISOString());
};
const addDays = (dayStr, n) => {
  const d = new Date(`${dayStr}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDay(d.toISOString());
};
const dayLabel = (dayStr) =>
  new Date(`${dayStr}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "numeric", day: "numeric" });

// Ticks once a second so open shifts show a live running total.
function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/* ---------------- Schedule ----------------
   Who is working which day, and on what. One row per person per day per
   job, so a day split between two orders is two rows and the hours still
   add up.

   These are planned hours. What actually happened is the time clock (the
   Time tab) and the work logs. No money here on purpose: pay rates and
   job cost live in GNWS Office, which keeps wages off the shop floor. */

const SHIFT_HOURS = 8;
const NO_JOB = "shop";

const scheduleFor = (schedule, day, person) => (schedule || []).filter((r) => r.date === day && r.person === person);
const scheduleHours = (rows) => rows.reduce((sum, r) => sum + (Number(r.hours) || 0), 0);
const fmtHours = (h) => String(Math.round((Number(h) || 0) * 10) / 10);

function ScheduleEditor({ row, team, workOrders, onSave, onDelete, onClose }) {
  useBackLayer(true, onClose);
  const [draft, setDraft] = useState(row);
  const set = (patch) => setDraft({ ...draft, ...patch });
  // Finished orders aren't worth scheduling against, but one already on
  // this row stays in the list so editing it doesn't silently move it.
  const jobs = (workOrders || []).filter((w) => !w.archived && (ACTIVE_WO_STATUSES.includes(w.status) || w.id === draft.workOrderId));
  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>{row.id ? "Edit this day" : "Add to the schedule"}</div>
          <CloseBtn onClose={onClose} />
        </div>
        <div className="flex flex-wrap gap-3">
          <Field label="Who" w={180}>
            <select style={inputStyle} value={draft.person} onChange={(e) => set({ person: e.target.value })}>
              <option value="">Pick someone</option>
              {(team || []).map((t) => <option key={t} value={t}>{t}</option>)}
              {draft.person && !(team || []).includes(draft.person) && <option value={draft.person}>{draft.person}</option>}
            </select>
          </Field>
          <Field label="Day" w={170}><input type="date" style={inputStyle} value={draft.date} onChange={(e) => set({ date: e.target.value })} /></Field>
          <Field label="Hours" w={90}><input type="number" step="0.5" min="0" style={inputStyle} value={draft.hours} onChange={(e) => set({ hours: e.target.value })} /></Field>
        </div>
        <Field label="Job">
          <select style={inputStyle} value={draft.workOrderId || NO_JOB} onChange={(e) => set({ workOrderId: e.target.value })}>
            <option value={NO_JOB}>Shop work, no order</option>
            {jobs.map((w) => <option key={w.id} value={w.id}>{w.number} · {woTitle(w) || w.customerName || "Untitled job"}</option>)}
          </select>
        </Field>
        <Field label="Note"><input style={inputStyle} value={draft.note || ""} onChange={(e) => set({ note: e.target.value })} placeholder="Anything worth saying about the day" /></Field>
        <div className="mt-4 flex gap-2 flex-wrap">
          <Btn kind="primary" big disabled={!draft.person || !draft.date} onClick={() => onSave(draft)}><Check size={16} /> Save</Btn>
          {row.id && <Btn onClick={() => onDelete(row.id)}><Trash2 size={14} /> Take off the schedule</Btn>}
        </div>
      </div>
    </div>
  );
}

/* My Week (Ero, Nov 16): one person's week on one screen. Their to-do
   list for the week, the orders assigned to them on the board, and the
   days they're on the schedule. Opens on whoever picked their name on
   this device; tap another name to see or fill in theirs, so Ero can
   hand out the week's tasks. A task not done by the end of its week
   carries over and shows at the top of the next one until it's checked. */
function MyWeekTab({ tasks, onChange, team, me, workOrders, schedule, products, onOpenWO }) {
  const [person, setPerson] = useState(me || team[0] || "");
  const [week, setWeek] = useState(() => weekStart(today()));
  const [draft, setDraft] = useState("");
  const thisWeek = weekStart(today());
  const weekEnd = addDays(week, 6);

  const mine = (tasks || []).filter((t) => t.person === person);
  const forWeek = mine.filter((t) => t.week === week);
  // Unfinished from earlier weeks only shows on the current week, so
  // looking back at an old week shows what that week really held.
  const carried = week === thisWeek ? mine.filter((t) => !t.done && t.week < week) : [];
  const open = [...carried, ...forWeek.filter((t) => !t.done)];
  const done = forWeek.filter((t) => t.done);

  const add = () => {
    const text = draft.trim();
    if (!text || !person) return;
    onChange([{ id: uid(), person, week, text, done: false, by: me || "", at: new Date().toISOString() }, ...(tasks || [])]);
    setDraft("");
  };
  const patch = (id, fields) => onChange((tasks || []).map((t) => (t.id === id ? { ...t, ...fields } : t)));
  const remove = (id) => onChange((tasks || []).filter((t) => t.id !== id));

  const orders = (workOrders || [])
    .filter((w) => (w.assignees || []).includes(person) && w.status !== "shipped" && !w.archived)
    .sort(byBoardRank);
  const shifts = (schedule || [])
    .filter((x) => x.person === person && x.date >= week && x.date <= weekEnd)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const woById = (id) => (workOrders || []).find((w) => w.id === id);

  const card = { background: C.panel, border: `1px solid ${C.kraftDark}` };
  const head = { fontWeight: 800, fontSize: 14 };

  // A plain function, not a component, so typing in a task keeps focus.
  const taskRow = (t, old) => (
    <div key={t.id} className="flex items-start gap-2 py-2" style={{ borderBottom: `1px solid ${C.kraft}` }}>
      <button
        onClick={() => patch(t.id, t.done ? { done: false, doneAt: null } : { done: true, doneAt: new Date().toISOString(), doneBy: me || "" })}
        className="shrink-0 mt-0.5 flex items-center justify-center rounded-sm"
        style={{ width: 20, height: 20, border: `1.5px solid ${t.done ? C.moss : C.kraftDark}`, background: t.done ? C.moss : "transparent" }}
        title={t.done ? "Done. Tap to undo" : "Tap when it's done"}
      >
        {t.done && <Check size={13} color="#fff" />}
      </button>
      <div className="flex-1 min-w-0">
        <input
          value={t.text} onChange={(e) => patch(t.id, { text: e.target.value })}
          style={{ ...inputStyle, border: "none", background: "transparent", padding: 0, textDecoration: t.done ? "line-through" : "none", color: t.done ? C.faint : C.ink }}
        />
        <div style={{ fontFamily: MONO, fontSize: 10, color: C.faint }}>
          {old ? `carried over from week of ${dayLabel(t.week)}` : ""}{old && t.by ? " · " : ""}{t.by && t.by !== person ? `from ${t.by}` : ""}
        </div>
      </div>
      <button onClick={() => remove(t.id)} title="Delete this task" style={{ color: C.faint, padding: 2 }}><X size={14} /></button>
    </div>
  );

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap gap-1.5">
          {team.map((n) => (
            <button key={n} onClick={() => setPerson(n)} className="px-3 py-1.5 rounded-sm"
              style={{ fontFamily: MONO, fontSize: 13, fontWeight: n === person ? 800 : 400, background: n === person ? C.ink : "transparent", color: n === person ? "#fff" : C.ink, border: `1px solid ${C.kraftDark}` }}>
              {n}{n === me ? " (me)" : ""}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2" style={{ fontFamily: MONO, fontSize: 13 }}>
          <Btn kind="ghost" onClick={() => setWeek(addDays(week, -7))}>‹</Btn>
          <span style={{ fontWeight: 700 }}>Week of {dayLabel(week)}{week === thisWeek ? " (this week)" : ""}</span>
          <Btn kind="ghost" onClick={() => setWeek(addDays(week, 7))}>›</Btn>
          {week !== thisWeek && <Btn kind="ghost" onClick={() => setWeek(thisWeek)}>This week</Btn>}
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="rounded-sm p-4" style={card}>
          <div style={head}>{person ? `${person}'s tasks` : "Tasks"} <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint, fontWeight: 400 }}>{open.length} to do · {done.length} done</span></div>
          <div className="flex gap-2 mt-3">
            <input
              style={inputStyle} value={draft} placeholder={person === me ? "Add a task for this week" : `Add a task for ${person}`}
              onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }}
            />
            <Btn kind="moss" onClick={add}><Plus size={14} /> Add</Btn>
          </div>
          <div className="mt-2">
            {carried.map((t) => taskRow(t, true))}
            {forWeek.filter((t) => !t.done).map((t) => taskRow(t, false))}
            {done.map((t) => taskRow(t, false))}
            {!open.length && !done.length && (
              <div className="py-4 text-center text-sm" style={{ color: C.faint }}>Nothing on the list for this week yet.</div>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-4">
          <div className="rounded-sm p-4" style={card}>
            <div style={head}>Orders assigned to {person || "…"} <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint, fontWeight: 400 }}>{orders.length}</span></div>
            <div className="mt-2">
              {orders.map((w) => (
                <button key={w.id} onClick={() => onOpenWO(w.id)} className="w-full text-left py-2" style={{ borderBottom: `1px solid ${C.kraft}` }}>
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ fontWeight: 700, fontSize: 13 }}>{woTitle(w) || w.customerName || "Untitled job"}</span>
                    <span className="px-1.5 rounded-sm shrink-0" style={{ fontFamily: MONO, fontSize: 10, background: STATUS_COLOR[w.status] || C.kraftDark, color: "#fff" }}>{STATUS_LABEL[w.status] || w.status}</span>
                  </div>
                  <div style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint }}>
                    {w.number}{w.readyByDate ? ` · ready ${w.readyByDate}` : ""}
                  </div>
                  {woLineSummary(w, products, 2) && <div style={{ fontFamily: MONO, fontSize: 10.5, color: C.faint }}>{woLineSummary(w, products, 2)}</div>}
                </button>
              ))}
              {!orders.length && <div className="py-3 text-sm" style={{ color: C.faint }}>No open orders assigned. Assign people on a work order, under "Assigned to".</div>}
            </div>
          </div>

          <div className="rounded-sm p-4" style={card}>
            <div style={head}>On the schedule this week</div>
            <div className="mt-2">
              {shifts.map((x) => {
                const w = woById(x.workOrderId);
                return (
                  <div key={x.id} className="py-1.5 flex items-center justify-between gap-2" style={{ borderBottom: `1px solid ${C.kraft}`, fontSize: 13 }}>
                    <span style={{ fontFamily: MONO, fontSize: 12 }}>{dayLabel(x.date)}</span>
                    {w ? <button onClick={() => onOpenWO(w.id)} className="text-right" style={{ fontWeight: 600 }}>{woTitle(w) || w.customerName}</button> : <span style={{ color: C.faint }}>{x.note || "General work"}</span>}
                  </div>
                );
              })}
              {!shifts.length && <div className="py-2 text-sm" style={{ color: C.faint }}>Nothing scheduled.</div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* Calendar view of the schedule (Leo, Dec 9): each day shows the jobs
   being worked and who is on them, plus orders due to ship that day. It
   reads and writes the same schedule rows as the crew grid (one row per
   person per day per job), so both views always agree. */
const JOB_COLORS = ["#7E2F21", "#4A5D3A", "#3F5A7A", "#B8862B", "#7A4A6E", "#A65D21", "#2F6B6B", "#5B4A3A"];
const jobColor = (id) => {
  if (!id || id === NO_JOB) return C.kraft;
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return JOB_COLORS[h % JOB_COLORS.length];
};
const monthStart = (dayStr) => `${dayStr.slice(0, 7)}-01`;
const addMonths = (dayStr, n) => {
  const d = new Date(`${monthStart(dayStr)}T12:00:00`);
  d.setMonth(d.getMonth() + n);
  return localDay(d.toISOString()).slice(0, 7) + "-01";
};

// One job on one day: tick who's on it and how long. Saving replaces that
// job's rows for the day, keeping each person's note.
function JobDayEditor({ start, team, workOrders, onSave, onDelete, onClose }) {
  useBackLayer(true, onClose);
  const [date, setDate] = useState(start.date);
  const [job, setJob] = useState(start.workOrderId || NO_JOB);
  const [hours, setHours] = useState(() => Object.fromEntries(start.rows.map((r) => [r.person, String(r.hours ?? SHIFT_HOURS)])));
  const people = [...new Set([...(team || []), ...start.rows.map((r) => r.person)])].filter(Boolean);
  const jobs = (workOrders || []).filter((w) => !w.archived && (ACTIVE_WO_STATUSES.includes(w.status) || w.id === start.workOrderId));
  const toggle = (p) => setHours((h) => { const n = { ...h }; if (p in n) delete n[p]; else n[p] = String(SHIFT_HOURS); return n; });
  const picked = Object.keys(hours);
  return (
    <div className="fixed inset-0 z-50 overflow-auto p-4" style={{ background: "rgba(34,29,25,0.6)" }}>
      <div className="rounded-sm p-5 w-full max-w-md mx-auto my-8" style={{ background: C.panel }}>
        <div className="flex items-center justify-between mb-4">
          <div style={{ fontWeight: 800, fontSize: 16 }}>{start.rows.length ? "Edit this job's day" : "Plan a job"}</div>
          <CloseBtn onClose={onClose} />
        </div>
        <div className="flex flex-wrap gap-3">
          <Field label="Day" w={170}><input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        </div>
        <Field label="Job">
          <select style={inputStyle} value={job} onChange={(e) => setJob(e.target.value)}>
            <option value={NO_JOB}>Shop work, no order</option>
            {jobs.map((w) => <option key={w.id} value={w.id}>{w.number} · {woTitle(w) || w.customerName || "Untitled job"}</option>)}
          </select>
        </Field>
        <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint, fontWeight: 700, margin: "12px 0 6px" }}>WHO'S ON IT</div>
        {people.length === 0 && <div className="text-sm" style={{ color: C.faint }}>Nobody on the roster yet. Add crew under Settings.</div>}
        <div className="space-y-1.5">
          {people.map((p) => (
            <div key={p} className="flex items-center gap-2">
              <label className="flex items-center gap-2 flex-1 cursor-pointer" style={{ fontWeight: p in hours ? 700 : 400 }}>
                <input type="checkbox" checked={p in hours} onChange={() => toggle(p)} /> {p}
              </label>
              {p in hours && (
                <>
                  <input type="number" step="0.5" min="0" style={{ ...inputStyle, width: 70 }} value={hours[p]} onChange={(e) => setHours({ ...hours, [p]: e.target.value })} />
                  <span style={{ fontSize: 12, color: C.faint }}>h</span>
                </>
              )}
            </div>
          ))}
        </div>
        <div className="mt-4 flex gap-2 flex-wrap">
          <Btn kind="primary" big disabled={!date || !picked.length} onClick={() => onSave({ date, workOrderId: job, hours })}><Check size={16} /> Save</Btn>
          {start.rows.length > 0 && <Btn onClick={onDelete}><Trash2 size={14} /> Take this job off the day</Btn>}
        </div>
      </div>
    </div>
  );
}

function ScheduleCalendar({ schedule, onChange, team, workOrders, onOpenWO }) {
  const [month, setMonth] = useState(monthStart(today()));
  const [editing, setEditing] = useState(null);
  const first = weekStart(month);
  const lastOfMonth = addDays(addMonths(month, 1), -1);
  const weeks = Math.ceil((Math.round((new Date(`${lastOfMonth}T12:00:00`) - new Date(`${first}T12:00:00`)) / 86400000) + 1) / 7);
  const days = Array.from({ length: weeks * 7 }, (_, i) => addDays(first, i));
  const woById = Object.fromEntries((workOrders || []).map((w) => [w.id, w]));
  const jobName = (id) => {
    if (!id || id === NO_JOB) return "Shop work";
    const w = woById[id];
    return w ? (woTitle(w) || w.customerName || w.number) : "Order since removed";
  };
  // Jobs on a day, each with who's on it, biggest first.
  const jobsOn = (d) => {
    const m = {};
    (schedule || []).filter((r) => r.date === d).forEach((r) => {
      const k = r.workOrderId || NO_JOB;
      (m[k] = m[k] || []).push(r);
    });
    return Object.entries(m).map(([id, rows]) => ({ id, rows })).sort((a, b) => scheduleHours(b.rows) - scheduleHours(a.rows));
  };
  // Orders due out that day (ship date, or ready-by when there's no ship date).
  const dueOn = (d) => (workOrders || []).filter((w) => !w.archived && w.status !== "shipped" && (w.shipDate || w.readyByDate) === d);

  const save = ({ date, workOrderId, hours }) => {
    const old = editing.rows;
    const keep = (schedule || []).filter((r) => !old.some((o) => o.id === r.id));
    const now = new Date().toISOString();
    const fresh = Object.entries(hours).map(([person, h]) => {
      const was = old.find((o) => o.person === person);
      return { ...(was || {}), id: was?.id || uid(), person, date, workOrderId: workOrderId || NO_JOB, hours: Number(h) || 0, note: was?.note || "", at: was?.at || now };
    });
    onChange([...fresh, ...keep]);
    setEditing(null);
  };
  const remove = () => {
    const ids = new Set(editing.rows.map((r) => r.id));
    onChange((schedule || []).filter((r) => !ids.has(r.id)));
    setEditing(null);
  };

  const label = new Date(`${month}T12:00:00`).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const thisMonth = month.slice(0, 7);
  return (
    <div>
      <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
        <div style={{ fontWeight: 800, fontSize: 16 }}>{label}</div>
        <div className="flex items-center gap-2">
          <Btn onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft size={14} /> Previous</Btn>
          <Btn onClick={() => setMonth(monthStart(today()))}>This month</Btn>
          <Btn onClick={() => setMonth(addMonths(month, 1))}>Next <ChevronLeft size={14} style={{ transform: "rotate(180deg)" }} /></Btn>
        </div>
      </div>
      <div className="hidden md:grid grid-cols-7 gap-px mb-px" style={{ fontFamily: MONO, fontSize: 11, color: C.faint, fontWeight: 700 }}>
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="px-2 py-1">{d}</div>)}
      </div>
      {/* A month grid on a wide screen, a list of days on a phone. */}
      <div className="grid grid-cols-1 md:grid-cols-7 gap-px rounded-sm overflow-hidden" style={{ background: C.kraftDark, border: `1px solid ${C.kraftDark}` }}>
        {days.map((d) => {
          const inMonth = d.slice(0, 7) === thisMonth;
          const jobs = jobsOn(d);
          const due = dueOn(d);
          const isToday = d === today();
          // On a phone the list starts at today, so past days don't push this week down.
          const pastOnPhone = d < today() && thisMonth === today().slice(0, 7);
          return (
            <div key={d} className={`p-1.5 md:min-h-28 ${inMonth && !pastOnPhone ? "" : "hidden md:block"}`}
              style={{ background: isToday ? "#FBF6EC" : C.panel, opacity: inMonth ? 1 : 0.5 }}>
              <div className="flex items-center justify-between mb-1">
                <span style={{ fontFamily: MONO, fontSize: 11, fontWeight: 800, color: isToday ? C.redwood : C.ink }}>
                  <span className="md:hidden">{dayLabel(d)}</span>
                  <span className="hidden md:inline">{Number(d.slice(8))}</span>
                </span>
                <button onClick={() => setEditing({ date: d, workOrderId: NO_JOB, rows: [] })} title={`Plan a job for ${dayLabel(d)}`}
                  className="rounded-sm px-1.5 hover:opacity-70" style={{ border: `1px dashed ${C.kraftDark}`, color: C.faint, fontSize: 11 }}>+</button>
              </div>
              {jobs.map((j) => (
                <button key={j.id} onClick={() => setEditing({ date: d, workOrderId: j.id, rows: j.rows })}
                  title={`${jobName(j.id)}: ${j.rows.map((r) => `${r.person} ${fmtHours(r.hours)} h`).join(", ")}`}
                  className="block w-full text-left rounded-sm px-1.5 py-1 mb-1 hover:opacity-85"
                  style={{ background: jobColor(j.id), color: j.id === NO_JOB ? C.ink : "#fff", fontSize: 11, lineHeight: 1.35 }}>
                  <div style={{ fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{jobName(j.id)}</div>
                  <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.9 }}>{j.rows.map((r) => r.person).join(", ")}</div>
                </button>
              ))}
              {due.map((w) => (
                <button key={w.id} onClick={() => onOpenWO && onOpenWO(w.id)} title="Due out this day"
                  className="block w-full text-left px-1 hover:underline" style={{ fontSize: 10.5, color: C.redwood, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  Ships: {woTitle(w) || w.customerName || w.number}
                </button>
              ))}
              {inMonth && !jobs.length && !due.length && <div className="md:hidden" style={{ fontSize: 11, color: C.faint }}>Nothing planned</div>}
            </div>
          );
        })}
      </div>
      <div className="mt-2" style={{ fontSize: 11, color: C.faint }}>Tap + to plan a job on a day, or tap a job to change who's on it. Red "Ships" lines are orders due out that day.</div>
      {editing && (
        <JobDayEditor start={editing} team={team} workOrders={workOrders} onSave={save} onDelete={remove} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

function ScheduleTab({ schedule, onChange, team, workOrders, me, onOpenWO }) {
  const [anchor, setAnchor] = useState(today());
  const [editing, setEditing] = useState(null);
  // Calendar (by job) or the crew grid (by person). Remembered on this device.
  const [view, setViewState] = useState(() => { try { return localStorage.getItem("gnws-schedule-view") || "calendar"; } catch { return "calendar"; } });
  const setView = (v) => { setViewState(v); try { localStorage.setItem("gnws-schedule-view", v); } catch { /* fine without it */ } };
  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart(anchor), i));
  const weekRows = (schedule || []).filter((r) => days.includes(r.date));
  const jobName = (id) => {
    if (!id || id === NO_JOB) return "Shop";
    const w = (workOrders || []).find((x) => x.id === id);
    return w ? (woTitle(w) || w.customerName || w.number) : "Order since removed";
  };
  // Everyone on the roster, plus anyone scheduled this week who isn't on it.
  const people = [...new Set([...(team || []), ...weekRows.map((r) => r.person)])].filter(Boolean);
  const save = (row) => {
    const clean = { ...row, hours: Number(row.hours) || 0, workOrderId: row.workOrderId || NO_JOB };
    onChange(row.id
      ? (schedule || []).map((r) => (r.id === row.id ? clean : r))
      : [{ ...clean, id: uid(), at: new Date().toISOString() }, ...(schedule || [])]);
    setEditing(null);
  };
  const remove = (id) => { onChange((schedule || []).filter((r) => r.id !== id)); setEditing(null); };
  const blank = (person, date) => ({ id: "", person: person || me || "", date, hours: SHIFT_HOURS, workOrderId: NO_JOB, note: "" });

  const byJob = {};
  weekRows.forEach((r) => { const k = r.workOrderId || NO_JOB; byJob[k] = (byJob[k] || 0) + (Number(r.hours) || 0); });
  const jobRows = Object.entries(byJob).sort((a, b) => b[1] - a[1]);

  const hcell = { padding: "6px 8px", fontFamily: MONO, fontSize: 11, color: C.faint, fontWeight: 700, borderBottom: `1px solid ${C.kraftDark}`, textAlign: "center", whiteSpace: "nowrap" };
  const cell = { padding: "5px 6px", borderBottom: `1px solid ${C.kraft}`, fontSize: 12, textAlign: "center" };

  const viewSwitch = (
    <div className="inline-flex rounded-sm overflow-hidden" style={{ border: `1px solid ${C.kraftDark}` }}>
      {[["calendar", "Calendar"], ["crew", "By crew"]].map(([id, lbl]) => (
        <button key={id} onClick={() => setView(id)} className="px-3 py-1.5 text-sm"
          style={{ fontWeight: 700, background: view === id ? C.ink : C.panel, color: view === id ? "#fff" : C.ink }}>{lbl}</button>
      ))}
    </div>
  );

  if (view === "calendar") return (
    <div className="max-w-6xl mx-auto">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
        <div style={{ fontWeight: 800, fontSize: 18 }}>Schedule</div>
        {viewSwitch}
      </div>
      <ScheduleCalendar schedule={schedule} onChange={onChange} team={team} workOrders={workOrders} onOpenWO={onOpenWO} />
    </div>
  );

  return (
    <div className="max-w-6xl mx-auto">
      <div className="mb-3">{viewSwitch}</div>
      <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
        <div>
          <div style={{ fontWeight: 800, fontSize: 18 }}>Schedule</div>
          <div style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
            Week of {dayLabel(days[0])} · {fmtHours(scheduleHours(weekRows))} hours planned
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Btn onClick={() => setAnchor(addDays(anchor, -7))}><ChevronLeft size={14} /> Previous</Btn>
          <Btn onClick={() => setAnchor(today())}>This week</Btn>
          <Btn onClick={() => setAnchor(addDays(anchor, 7))}>Next <ChevronLeft size={14} style={{ transform: "rotate(180deg)" }} /></Btn>
          <Btn kind="primary" onClick={() => setEditing(blank(me, today()))}><Plus size={14} /> Add</Btn>
        </div>
      </div>

      <div className="overflow-x-auto rounded-sm mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 780 }}>
          <thead>
            <tr>
              <th style={{ ...hcell, textAlign: "left", minWidth: 110 }}>Crew</th>
              {days.map((d) => (
                <th key={d} style={{ ...hcell, background: d === today() ? "#FBF6EC" : "transparent" }}>
                  {dayLabel(d)}
                  <div style={{ fontWeight: 400 }}>{fmtHours(scheduleHours(weekRows.filter((r) => r.date === d)))} h</div>
                </th>
              ))}
              <th style={hcell}>Week</th>
            </tr>
          </thead>
          <tbody>
            {people.length === 0 && (
              <tr><td colSpan={9} style={{ ...cell, padding: 20, color: C.faint }}>Nobody on the roster yet. Add crew under Settings.</td></tr>
            )}
            {people.map((p) => (
              <tr key={p}>
                <td style={{ ...cell, textAlign: "left", fontWeight: 700 }}>{p}</td>
                {days.map((d) => (
                  <td key={d} style={{ ...cell, verticalAlign: "top", background: d === today() ? "#FBF6EC" : "transparent" }}>
                    {scheduleFor(schedule, d, p).map((r) => (
                      <button
                        key={r.id} onClick={() => setEditing(r)} title={r.note || jobName(r.workOrderId)}
                        className="block w-full text-left rounded-sm px-1.5 py-1 mb-1 hover:opacity-85"
                        style={{
                          background: r.workOrderId && r.workOrderId !== NO_JOB ? C.ink : C.kraft,
                          color: r.workOrderId && r.workOrderId !== NO_JOB ? "#fff" : C.ink,
                          fontSize: 11, lineHeight: 1.35,
                        }}
                      >
                        <div style={{ fontWeight: 800, fontFamily: MONO }}>{fmtHours(r.hours)} h</div>
                        <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{jobName(r.workOrderId)}</div>
                      </button>
                    ))}
                    <button
                      onClick={() => setEditing(blank(p, d))} title={`Put ${p} on a job for ${dayLabel(d)}`}
                      className="w-full rounded-sm hover:opacity-70"
                      style={{ border: `1px dashed ${C.kraftDark}`, color: C.faint, fontSize: 11, padding: "1px 0" }}
                    >
                      +
                    </button>
                  </td>
                ))}
                <td style={{ ...cell, fontWeight: 800, fontFamily: MONO }}>{fmtHours(scheduleHours(weekRows.filter((r) => r.person === p)))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="px-4 py-3" style={{ borderBottom: `1px solid ${C.kraftDark}`, fontWeight: 800 }}>This week by job</div>
        {jobRows.length === 0 && <div className="px-4 py-6 text-center text-sm" style={{ color: C.faint }}>Nothing scheduled this week yet.</div>}
        {jobRows.map(([id, hours]) => (
          <div key={id} className="px-4 py-2 flex items-center justify-between" style={{ borderBottom: `1px solid ${C.kraft}` }}>
            {id !== NO_JOB && onOpenWO
              ? <button onClick={() => onOpenWO(id)} className="text-left hover:underline" style={{ fontWeight: 700 }}>{jobName(id)}</button>
              : <span style={{ fontWeight: 700 }}>{jobName(id)}</span>}
            <span style={{ fontFamily: MONO, fontWeight: 800 }}>{fmtHours(hours)} h</span>
          </div>
        ))}
      </div>

      {editing && (
        <ScheduleEditor
          row={editing} team={team} workOrders={workOrders}
          onSave={save} onDelete={remove} onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

// One line per change on a shift: "Tommy, 4:12 PM: in 7:30 AM → 7:00 AM".
function shiftEditText(e) {
  const when = new Date(e.at).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
  if (e.field === "added") return `${e.by}, ${when}: added this shift by hand`;
  const v = (x) => {
    if (e.field === "lunch") return x ? "no lunch" : "30 min lunch";
    if (e.field === "person") return x || "nobody";
    return x ? fmtClock(x) : "not set";
  };
  const what = e.field === "lunch" ? "lunch" : e.field === "person" ? "person" : e.field === "in" ? "in" : "out";
  return `${e.by}, ${new Date(e.at).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" })}: ${what} ${v(e.from)} → ${v(e.to)}`;
}
function ShiftEdits({ shift }) {
  const edits = shift.edits || [];
  if (!edits.length) return null;
  return (
    <div className="mt-1 space-y-0.5">
      {edits.map((e, i) => (
        <div key={i} className="text-xs" style={{ fontFamily: MONO, color: C.faint }}>
          <Pencil size={10} className="inline mr-1" />{shiftEditText(e)}
        </div>
      ))}
    </div>
  );
}

// Someone left the clock running overnight: ask when they actually left,
// then they can clock in fresh for today.
function ForgotClockOut({ shift, onSave }) {
  const [t, setT] = useState("16:30");
  const [err, setErr] = useState("");
  const d = localDay(shift.clockIn);
  const save = () => {
    const outIso = fromLocalInput(`${d}T${t}`);
    if (!(new Date(outIso) > new Date(shift.clockIn))) { setErr("That's before you clocked in."); return; }
    onSave(outIso);
  };
  return (
    <div className="rounded-sm p-4 mt-3" style={{ background: "#FBEFEA", border: `1px solid ${C.redwood}` }}>
      <div style={{ fontWeight: 800, color: C.redwood }}>You never clocked out on {dayLabel(d)}.</div>
      <div className="text-sm mt-1">You clocked in at {fmtClock(shift.clockIn)}. What time did you leave?</div>
      <div className="flex items-end gap-2 mt-2">
        <Field label="Left at" w={130}>
          <input type="time" style={inputStyle} value={t} onChange={(e) => { setT(e.target.value); setErr(""); }} />
        </Field>
        <Btn kind="moss" onClick={save}><Check size={13} /> Save</Btn>
      </div>
      {err && <div className="text-sm mt-1" style={{ color: C.redwood }}>{err}</div>}
      <div className="text-xs mt-1" style={{ color: C.faint }}>This is recorded with your name. Then you can clock in for today.</div>
    </div>
  );
}

function TimeClockTab({ shifts, onChange, team, whoWorking, setWhoWorking, onAddTeamMember, runGrouped, haul, onHaulChange, drives, onDrivesChange, sortLog, workOrders, onUpdateSort, onPatchSort, onOpenWO, me }) {
  const [view, setView] = useState("clock");
  const [day, setDay] = useState(localToday());
  const [editingId, setEditingId] = useState(null);
  // Fixing one of your own shifts from the clock screen: { id, in, out, lunch }.
  const [myEdit, setMyEdit] = useState(null);

  const openShifts = shifts.filter((s) => !s.clockOut);
  const now = useNow(openShifts.length > 0);

  const mineOpen = shifts.find((s) => s.person === whoWorking && !s.clockOut) || null;

  const clockIn = () => {
    if (!whoWorking || mineOpen) return;
    onChange([
      { id: uid(), person: whoWorking, clockIn: new Date().toISOString(), clockOut: null, breaks: [], note: "", autoLunch: true },
      ...shifts,
    ]);
  };
  const clockOut = () => {
    if (!mineOpen) return;
    const stamp = new Date().toISOString();
    onChange(shifts.map((s) => (s.id === mineOpen.id
      ? { ...s, clockOut: stamp, breaks: (s.breaks || []).map((b) => (b.end ? b : { ...b, end: stamp })) }
      : s)));
    setDayCheck(true);
  };

  /* Each person's own check of their day, right after they clock out:
     their clock times, lunch, and what they logged. Looks right, or say
     what's off for the shift lead. Saved on the day's shifts (selfOk,
     selfIssue), and shown to the lead on End of day. */
  const [dayCheck, setDayCheck] = useState(false);
  const [issue, setIssue] = useState(null); // text while saying what's off
  const markMyDay = (patch) => {
    const ids = shifts.filter((s) => s.person === whoWorking && s.clockIn && localDay(s.clockIn) === localDay(new Date().toISOString()) && s.clockOut).map((s) => s.id);
    onChange(shifts.map((s) => (ids.includes(s.id) ? { ...s, ...patch, selfAt: new Date().toISOString() } : s)));
    setDayCheck(false); setIssue(null);
  };
  const toggleBreak = () => {
    if (!mineOpen) return;
    const stamp = new Date().toISOString();
    const running = openBreak(mineOpen);
    onChange(shifts.map((s) => {
      if (s.id !== mineOpen.id) return s;
      const breaks = running
        ? (s.breaks || []).map((b) => (b.start === running.start && !b.end ? { ...b, end: stamp } : b))
        : [...(s.breaks || []), { id: uid(), start: stamp, end: null }];
      return { ...s, breaks };
    }));
  };

  /* Every change to a clock time is written on the shift (Ero, Dec 14):
     who changed what, from what, to what, and when. People can fix their
     own times from the clock screen, and the lead sees the record. A field
     typed into a few times in a row by the same person is one entry. */
  const EDIT_FIELDS = { clockIn: "in", clockOut: "out", person: "person", noLunch: "lunch" };
  const updateShift = (id, patch) =>
    onChange(shifts.map((s) => {
      if (s.id !== id) return s;
      const by = me || whoWorking || "someone";
      const at = new Date().toISOString();
      let edits = [...(s.edits || [])];
      for (const [field, label] of Object.entries(EDIT_FIELDS)) {
        if (!(field in patch) || patch[field] === s[field]) continue;
        const last = edits[edits.length - 1];
        if (last && last.field === label && last.by === by && Date.now() - Date.parse(last.at) < 120000) {
          edits[edits.length - 1] = { ...last, to: patch[field], at };
        } else {
          edits.push({ at, by, field: label, from: s[field] ?? null, to: patch[field] ?? null });
        }
      }
      return { ...s, ...patch, edited: true, edits };
    }));
  const removeShift = (id) => onChange(shifts.filter((s) => s.id !== id));
  /* Adding a shift by hand (Ero, Dec 16): the name buttons used to drop a
     new 8 to 4 shift on every tap, so Will ended up with eight copies of
     one day. Now "Add a shift" opens a form, nothing is saved until Save,
     and a shift that overlaps one the person already has is refused. */
  const [draft, setDraft] = useState(null); // { person, in, out, lunch }
  const [draftErr, setDraftErr] = useState("");
  const overlapsFor = (person, inIso, outIso, exceptId) => shifts.filter((x) => x.id !== exceptId && x.person === person && x.clockIn
    && new Date(inIso) < new Date(x.clockOut || Date.now()) && new Date(x.clockIn) < new Date(outIso || Date.now()));
  const saveDraft = (forDay) => {
    if (!draft?.person) { setDraftErr("Pick who this shift is for."); return; }
    const inIso = fromLocalInput(`${forDay}T${draft.in}`);
    const outIso = fromLocalInput(`${forDay}T${draft.out}`);
    if (!(new Date(outIso) > new Date(inIso))) { setDraftErr("Clock out has to be after clock in."); return; }
    const clash = overlapsFor(draft.person, inIso, outIso);
    if (clash.length) {
      setDraftErr(`${draft.person} already has ${fmtClock(clash[0].clockIn)} to ${clash[0].clockOut ? fmtClock(clash[0].clockOut) : "now"} then. Edit that shift instead.`);
      return;
    }
    const by = me || whoWorking || "someone";
    const s = {
      id: uid(), person: draft.person, clockIn: inIso, clockOut: outIso,
      breaks: [], note: "", edited: true, manual: true, autoLunch: true, ...(draft.lunch ? {} : { noLunch: true }),
      edits: [{ at: new Date().toISOString(), by, field: "added", from: null, to: `${draft.in} to ${draft.out}` }],
    };
    onChange([s, ...shifts]);
    setDraft(null); setDraftErr("");
  };
  const deleteShift = (s) => {
    if (!window.confirm(`Delete ${s.person}'s shift, ${fmtClock(s.clockIn)} to ${s.clockOut ? fmtClock(s.clockOut) : "now"}?`)) return;
    removeShift(s.id);
  };

  /* ---- My day: the check after clocking out ---- */
  const DayCheck = () => {
    const d = localDay(new Date().toISOString());
    const mine = shifts.filter((s) => s.person === whoWorking && s.clockIn && localDay(s.clockIn) === d && s.clockOut)
      .sort((a, b) => new Date(a.clockIn) - new Date(b.clockIn));
    if (!mine.length) return null;
    const ok = mine.every((s) => s.selfOk);
    const flagged = mine.find((s) => s.selfIssue);
    // Already answered: a small line, with a way to look again.
    if ((ok || flagged) && !dayCheck) {
      return (
        <div className="rounded-sm px-4 py-3 mb-4 flex items-center justify-between gap-2 flex-wrap text-sm" style={{ background: ok ? "#E3EEDC" : "#FBEFEA", border: `1px solid ${ok ? C.moss : C.redwood}` }}>
          <span style={{ fontWeight: 700, color: ok ? C.moss : C.redwood }}>
            {ok ? <><Check size={13} className="inline" /> You said today looks right.</> : `You told the lead: "${flagged.selfIssue}"`}
          </span>
          <button className="underline text-xs" onClick={() => setDayCheck(true)}>Look again</button>
        </div>
      );
    }
    const totalSec = mine.reduce((a, s) => a + shiftSeconds(s, now), 0);
    const lunchSec = mine.reduce((a, s) => a + shiftLunchSeconds(s, now), 0);
    const brkSec = mine.reduce((a, s) => a + shiftBreakSeconds(s, now), 0);
    const crewOf = (e) => (e.crew?.length ? e.crew : (e.by || "").split(" + ").filter(Boolean));
    const myWork = (sortLog || []).filter((e) => (e.startedAt ? localDay(e.startedAt) : e.date) === d && crewOf(e).includes(whoWorking) && Number(e.seconds) > 0);
    const woNum = (e) => (workOrders || []).find((w) => w.id === e.workOrderId)?.number || e.workOrderNumber || (e.runNumber ? `Run ${e.runNumber}` : "");
    const myDrives = driveTrips(drives).filter((e) => e.person === whoWorking && e.date === d);
    const row = { display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0", borderTop: `1px solid ${C.kraft}` };
    return (
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `2px solid ${C.moss}` }}>
        <div style={{ fontWeight: 800, fontSize: 16 }}>Does today look right, {whoWorking}?</div>
        <div className="text-xs mb-2" style={{ color: C.faint }}>Check your hours before you go. This is what you get paid on.</div>
        <div className="text-sm">
          {mine.map((s) => (
            <div key={s.id} style={row}>
              <span>Clocked in {fmtClock(s.clockIn)}, out {fmtClock(s.clockOut)}</span>
              <span style={{ fontFamily: MONO }}>{fmtDuration(shiftSeconds(s, now) + shiftLunchSeconds(s, now)).slice(0, 5)}</span>
            </div>
          ))}
          {brkSec > 0 && <div style={row}><span>Breaks you logged</span><span style={{ fontFamily: MONO }}>{fmtDuration(brkSec).slice(0, 5)} off</span></div>}
          {lunchSec > 0 && <div style={row}><span>Lunch</span><span style={{ fontFamily: MONO }}>{fmtDuration(lunchSec).slice(0, 5)} off</span></div>}
          <div style={{ ...row, fontWeight: 800 }}><span>Paid hours</span><span style={{ fontFamily: MONO }}>{hoursDecimal(totalSec).toFixed(2)}h</span></div>
          {myWork.length > 0 && (
            <div className="mt-2">
              <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>WORK YOU LOGGED</div>
              {myWork.map((e) => (
                <div key={e.id} style={{ ...row, borderTop: "none", padding: "2px 0" }}>
                  <span>{stepLabel(logStep(e))}{woNum(e) ? ` · ${woNum(e)}` : ""}</span>
                  <span style={{ fontFamily: MONO }}>{fmtDuration(Number(e.seconds) || 0).slice(0, 5)}</span>
                </div>
              ))}
            </div>
          )}
          {myDrives.length > 0 && (
            <div className="mt-2">
              <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>DRIVING TO PAY YOU BACK</div>
              {myDrives.map((e) => (
                <div key={e.id} style={{ ...row, borderTop: "none", padding: "2px 0" }}>
                  <span>{driveText(e)}{e.note ? ` · ${e.note}` : ""}</span>
                  <span style={{ fontFamily: MONO }}>{money(e.amount)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        {issue === null ? (
          <div className="mt-3 flex gap-2 flex-wrap">
            <Btn kind="moss" big onClick={() => markMyDay({ selfOk: true, selfIssue: "" })}><Check size={16} /> Looks right</Btn>
            <Btn onClick={() => setIssue("")}><AlertTriangle size={13} /> Something's off</Btn>
          </div>
        ) : (
          <div className="mt-3">
            <Field label="What's off? The shift lead will see this and fix it.">
              <input autoFocus style={inputStyle} value={issue} placeholder="I forgot to clock out for lunch, I came in at 7…" onChange={(e) => setIssue(e.target.value)} />
            </Field>
            <div className="mt-2 flex gap-2">
              <Btn onClick={() => setIssue(null)}>Back</Btn>
              <Btn kind="primary" disabled={!issue.trim()} onClick={() => markMyDay({ selfOk: false, selfIssue: issue.trim() })}>Send to the lead</Btn>
            </div>
          </div>
        )}
      </div>
    );
  };

  /* ---- Clock view: the crew-facing screen ---- */
  const ClockView = () => {
    const mineToday = shifts
      .filter((s) => s.person === whoWorking && s.clockIn && localDay(s.clockIn) === localToday())
      .sort((a, b) => new Date(b.clockIn) - new Date(a.clockIn));
    const todaySec = mineToday.reduce((sum, s) => sum + shiftSeconds(s, now), 0);
    const onBreakNow = mineOpen && isOnBreak(mineOpen);
    // Still on the clock from an earlier day: they forgot to clock out.
    // Ask when they left instead of showing a 30-hour shift.
    const leftOpen = mineOpen && localDay(mineOpen.clockIn) !== localToday() ? mineOpen : null;

    return (
      <div>
        <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
          <Field label="Who's clocking in" required>
            <WhoSelect team={team} current={whoWorking} onChange={setWhoWorking} onAddMember={onAddTeamMember} big />
          </Field>

          {!whoWorking ? (
            <div className="text-sm text-center py-6" style={{ color: C.faint }}>Pick your name to clock in.</div>
          ) : leftOpen ? (
            <ForgotClockOut shift={leftOpen} onSave={(outIso) => {
              updateShift(leftOpen.id, { clockOut: outIso, breaks: (leftOpen.breaks || []).map((b) => (b.end ? b : { ...b, end: outIso })) });
            }} />
          ) : (
            <>
              <div className="text-center py-5">
                <div style={{ fontFamily: MONO, fontSize: 12, letterSpacing: "0.08em", color: C.faint }}>
                  {mineOpen ? (onBreakNow ? "ON BREAK" : "ON THE CLOCK") : "CLOCKED OUT"}
                </div>
                <div style={{ fontFamily: MONO, fontSize: 44, fontWeight: 800, lineHeight: 1.1, color: onBreakNow ? C.gold : mineOpen ? C.moss : C.ink }}>
                  {fmtDuration(mineOpen ? shiftSeconds(mineOpen, now) : todaySec)}
                </div>
                <div className="mt-1 text-sm" style={{ color: C.faint }}>
                  {mineOpen
                    ? `since ${fmtClock(mineOpen.clockIn)}${todaySec > shiftSeconds(mineOpen, now) ? ` · ${fmtDuration(todaySec)} today` : ""}`
                    : todaySec > 0 ? "logged today" : "nothing logged today"}
                </div>
                {mineOpen && mineOpen.autoLunch && !mineOpen.noLunch && shiftSeconds(mineOpen, now) > LUNCH_AFTER_SEC && shiftBreakSeconds(mineOpen, now) < LUNCH_SEC && (
                  <div className="mt-1 text-xs" style={{ color: C.gold }}>30 min for lunch comes off when you clock out.</div>
                )}
              </div>

              <div className="flex flex-col gap-2">
                {!mineOpen ? (
                  <button
                    onClick={clockIn}
                    className="w-full rounded-sm font-bold"
                    style={{ background: C.moss, color: "#fff", fontFamily: MONO, fontSize: 18, padding: "18px 12px", letterSpacing: "0.05em" }}
                  >
                    CLOCK IN
                  </button>
                ) : (
                  <>
                    <button
                      onClick={toggleBreak}
                      className="w-full rounded-sm font-bold"
                      style={{ background: onBreakNow ? C.moss : C.gold, color: "#fff", fontFamily: MONO, fontSize: 16, padding: "16px 12px", letterSpacing: "0.05em" }}
                    >
                      {onBreakNow ? "END BREAK" : "START BREAK"}
                    </button>
                    <button
                      onClick={clockOut}
                      className="w-full rounded-sm font-bold"
                      style={{ background: C.redwood, color: "#fff", fontFamily: MONO, fontSize: 18, padding: "18px 12px", letterSpacing: "0.05em" }}
                    >
                      CLOCK OUT
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>

        {whoWorking && !mineOpen && DayCheck()}

        <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
          <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 8 }}>
            On the clock now {openShifts.length > 0 && <span style={{ fontFamily: MONO, color: C.faint, fontWeight: 400 }}>({openShifts.length})</span>}
          </div>
          {openShifts.length === 0 ? (
            <div className="text-sm text-center py-4" style={{ color: C.faint }}>Nobody's clocked in.</div>
          ) : (
            <div className="space-y-2">
              {openShifts.map((s) => {
                const br = isOnBreak(s);
                return (
                  <div key={s.id} className="flex items-center justify-between px-3 py-2 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
                    <div>
                      <div style={{ fontWeight: 700 }}>{s.person}</div>
                      <div style={{ fontFamily: MONO, fontSize: 11, color: br ? C.gold : C.faint }}>
                        {br ? "on break · " : ""}in at {fmtClock(s.clockIn)}
                      </div>
                    </div>
                    <div style={{ fontFamily: MONO, fontWeight: 800, color: br ? C.gold : C.moss }}>{fmtDuration(shiftSeconds(s, now))}</div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {mineToday.length > 0 && (
          <div className="rounded-sm p-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 8 }}>My shifts today</div>
            <div className="space-y-1.5">
              {mineToday.map((s) => {
                const open = myEdit?.id === s.id;
                const hhmm = (iso) => (iso ? toLocalInput(iso).slice(11, 16) : "");
                const atTime = (iso, t) => {
                  if (!t) return null;
                  const d = toLocalInput(iso || s.clockIn).slice(0, 10);
                  return fromLocalInput(`${d}T${t}`);
                };
                const save = () => {
                  const patch = {};
                  const inIso = atTime(s.clockIn, myEdit.in);
                  if (inIso && inIso !== s.clockIn) patch.clockIn = inIso;
                  if (s.clockOut) {
                    const outIso = atTime(s.clockOut, myEdit.out);
                    if (outIso && outIso !== s.clockOut) patch.clockOut = outIso;
                  }
                  const noLunch = !myEdit.lunch;
                  if (noLunch !== !!s.noLunch) Object.assign(patch, noLunch ? { noLunch: true } : { noLunch: false, autoLunch: true });
                  if ((patch.clockOut || s.clockOut) && new Date(patch.clockOut || s.clockOut) <= new Date(patch.clockIn || s.clockIn)) return;
                  if (Object.keys(patch).length) updateShift(s.id, patch);
                  setMyEdit(null);
                };
                return (
                  <div key={s.id} className="px-3 py-2 rounded-sm text-sm" style={{ background: C.paper }}>
                    <div className="flex justify-between items-center gap-2">
                      <span style={{ fontFamily: MONO }}>
                        {fmtClock(s.clockIn)} – {s.clockOut ? fmtClock(s.clockOut) : "now"}
                        {(s.breaks || []).length > 0 && <span style={{ color: C.faint }}> · {(s.breaks || []).length} break</span>}
                      </span>
                      <span className="flex items-center gap-2">
                        <span style={{ fontFamily: MONO, fontWeight: 700 }}>{fmtDuration(shiftSeconds(s, now))}</span>
                        <button
                          onClick={() => setMyEdit(open ? null : { id: s.id, in: hhmm(s.clockIn), out: hhmm(s.clockOut), lunch: !s.noLunch })}
                          className="opacity-60 hover:opacity-100 p-1" title="Fix my time" aria-label="Fix my time"
                        >
                          <Pencil size={14} />
                        </button>
                      </span>
                    </div>
                    {open && (
                      <div className="mt-2 pt-2" style={{ borderTop: `1px solid ${C.kraft}` }}>
                        <div className="flex flex-wrap items-end gap-2">
                          <Field label="Clocked in" w={130}>
                            <input type="time" style={inputStyle} value={myEdit.in} onChange={(e) => setMyEdit({ ...myEdit, in: e.target.value })} />
                          </Field>
                          {s.clockOut && (
                            <Field label="Clocked out" w={130}>
                              <input type="time" style={inputStyle} value={myEdit.out} onChange={(e) => setMyEdit({ ...myEdit, out: e.target.value })} />
                            </Field>
                          )}
                        </div>
                        <label className="flex items-center gap-2 mt-2 text-sm">
                          <input type="checkbox" checked={myEdit.lunch} onChange={(e) => setMyEdit({ ...myEdit, lunch: e.target.checked })} />
                          I took a 30 min lunch
                        </label>
                        <div className="flex items-center gap-2 mt-2">
                          <Btn kind="moss" onClick={save}><Check size={13} /> Save</Btn>
                          <Btn onClick={() => setMyEdit(null)}>Cancel</Btn>
                          <span className="text-xs" style={{ color: C.faint }}>Changes are recorded with your name.</span>
                        </div>
                      </div>
                    )}
                    <ShiftEdits shift={s} />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  /* ---- Timesheet: one day, everyone, fully editable ---- */
  const TimesheetView = () => {
    const dayShifts = shifts
      .filter((s) => s.clockIn && localDay(s.clockIn) === day)
      .sort((a, b) => new Date(a.clockIn) - new Date(b.clockIn));
    const people = [...new Set(dayShifts.map((s) => s.person))];
    const dayTotal = dayShifts.reduce((sum, s) => sum + shiftSeconds(s, now), 0);

    return (
      <div>
        <div className="flex flex-wrap items-end gap-2 mb-4">
          <Field label="Day" w={170}>
            <input type="date" style={inputStyle} value={day} onChange={(e) => setDay(e.target.value)} />
          </Field>
          <Btn onClick={() => setDay(addDays(day, -1))}>← Prev</Btn>
          <Btn onClick={() => setDay(localToday())}>Today</Btn>
          <Btn onClick={() => setDay(addDays(day, 1))}>Next →</Btn>
        </div>

        <div className="rounded-sm p-4 mb-3" style={{ background: C.ink, color: "#fff" }}>
          <div className="flex justify-between items-center">
            <span style={{ fontWeight: 800 }}>{dayLabel(day)}</span>
            <span style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800 }}>
              {fmtDuration(dayTotal)} <span style={{ fontSize: 13, color: C.kraftDark }}>({hoursDecimal(dayTotal).toFixed(2)}h)</span>
            </span>
          </div>
        </div>

        {!draft ? (
          <div className="mb-3">
            <Btn onClick={() => { setDraft({ person: "", in: "08:00", out: "16:30", lunch: true }); setDraftErr(""); }}><Plus size={12} /> Add a shift by hand</Btn>
          </div>
        ) : (
          <div className="rounded-sm p-3 mb-3" style={{ background: C.panel, border: `2px solid ${C.moss}` }}>
            <div style={{ fontWeight: 800, marginBottom: 6 }}>Add a shift for {dayLabel(day)}</div>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="Who" w={160}>
                <select style={inputStyle} value={draft.person} onChange={(e) => { setDraft({ ...draft, person: e.target.value }); setDraftErr(""); }}>
                  <option value="">Pick a name</option>
                  {team.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </Field>
              <Field label="Clocked in" w={130}>
                <input type="time" style={inputStyle} value={draft.in} onChange={(e) => { setDraft({ ...draft, in: e.target.value }); setDraftErr(""); }} />
              </Field>
              <Field label="Clocked out" w={130}>
                <input type="time" style={inputStyle} value={draft.out} onChange={(e) => { setDraft({ ...draft, out: e.target.value }); setDraftErr(""); }} />
              </Field>
            </div>
            <label className="flex items-center gap-2 mt-2 text-sm">
              <input type="checkbox" checked={draft.lunch} onChange={(e) => setDraft({ ...draft, lunch: e.target.checked })} />
              Took a 30 min lunch
            </label>
            {draftErr && <div className="mt-2 text-sm" style={{ color: C.redwood, fontWeight: 700 }}>{draftErr}</div>}
            <div className="flex gap-2 mt-2">
              <Btn kind="moss" onClick={() => saveDraft(day)}><Check size={13} /> Save shift</Btn>
              <Btn onClick={() => { setDraft(null); setDraftErr(""); }}>Cancel</Btn>
            </div>
          </div>
        )}

        {dayShifts.length === 0 ? (
          <div className="rounded-sm p-8 text-center" style={{ background: C.panel, border: `1px dashed ${C.kraftDark}`, color: C.faint }}>
            Nothing logged on {dayLabel(day)}. Use "Add a shift by hand" above if someone forgot to clock in.
          </div>
        ) : (
          people.map((person) => {
            const rows = dayShifts.filter((s) => s.person === person);
            const personSec = rows.reduce((sum, s) => sum + shiftSeconds(s, now), 0);
            return (
              <div key={person} className="rounded-sm mb-3 overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
                <div className="px-4 py-2 flex justify-between items-center" style={{ borderBottom: `1px solid ${C.kraft}` }}>
                  <span style={{ fontWeight: 800 }}>{person}</span>
                  <span style={{ fontFamily: MONO, fontWeight: 800 }}>
                    {fmtDuration(personSec)} <span style={{ color: C.faint, fontWeight: 400 }}>({hoursDecimal(personSec).toFixed(2)}h)</span>
                  </span>
                </div>
                {rows.map((s) => {
                  const editing = editingId === s.id;
                  const brSec = shiftBreakSeconds(s, now);
                  return (
                    <div key={s.id} style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <div className="px-4 py-2 flex items-center justify-between gap-2 flex-wrap">
                        <div style={{ fontFamily: MONO, fontSize: 13 }}>
                          {fmtClock(s.clockIn)} – {s.clockOut ? fmtClock(s.clockOut) : localDay(s.clockIn) !== localToday()
                            ? <span style={{ color: C.redwood, fontWeight: 700 }}>never clocked out, set the out time</span>
                            : <span style={{ color: C.moss }}>on the clock</span>}
                          {brSec > 0 && <span style={{ color: C.faint }}> · {fmtDuration(brSec)} break</span>}
                          {shiftLunchSeconds(s, now) > 0 && <span style={{ color: C.faint }}> · {fmtDuration(shiftLunchSeconds(s, now)).slice(0, 5)} lunch</span>}
                          {s.edited && <span style={{ color: C.faint }}> · edited</span>}
                          {overlapsFor(s.person, s.clockIn, s.clockOut, s.id).length > 0 && (
                            <span style={{ color: C.redwood, fontWeight: 700 }}> · overlaps another shift, counted twice</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <span style={{ fontFamily: MONO, fontWeight: 700 }}>{fmtDuration(shiftSeconds(s, now))}</span>
                          <button onClick={() => setEditingId(editing ? null : s.id)} className="opacity-50 hover:opacity-100" title="Edit"><Pencil size={13} /></button>
                          <button onClick={() => deleteShift(s)} className="opacity-40 hover:opacity-100" title="Delete"><Trash2 size={13} /></button>
                        </div>
                      </div>
                      {(s.edits || []).length > 0 && <div className="px-4 pb-2 -mt-1"><ShiftEdits shift={s} /></div>}

                      {editing && (
                        <div className="px-4 pb-4 pt-1" style={{ background: C.paper }}>
                          <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
                            <Field label="Clocked in">
                              <input
                                type="datetime-local" style={inputStyle}
                                value={toLocalInput(s.clockIn)}
                                onChange={(e) => updateShift(s.id, { clockIn: fromLocalInput(e.target.value) })}
                              />
                            </Field>
                            <Field label="Clocked out">
                              <input
                                type="datetime-local" style={inputStyle}
                                value={toLocalInput(s.clockOut)}
                                onChange={(e) => updateShift(s.id, { clockOut: fromLocalInput(e.target.value) })}
                              />
                            </Field>
                            <Field label="Person">
                              <select style={inputStyle} value={s.person} onChange={(e) => updateShift(s.id, { person: e.target.value })}>
                                {[...new Set([...team, s.person])].map((n) => <option key={n} value={n}>{n}</option>)}
                              </select>
                            </Field>
                          </div>
                          <label className="flex items-center gap-2 mt-2 text-sm">
                            <input type="checkbox" checked={!!s.autoLunch && !s.noLunch}
                              onChange={(e) => updateShift(s.id, e.target.checked ? { autoLunch: true, noLunch: false } : { noLunch: true })} />
                            Take 30 min off for lunch <span style={{ color: C.faint }}>(shifts over 5 hours; untick if they worked straight through)</span>
                          </label>
                          {!s.clockOut && (
                            <div className="mt-2">
                              <Btn kind="moss" onClick={() => updateShift(s.id, { clockOut: new Date().toISOString() })}>
                                <Check size={13} /> Close out now
                              </Btn>
                            </div>
                          )}

                          <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-xs" style={{ fontFamily: MONO, color: C.faint }}>BREAKS</span>
                              <Btn onClick={() => updateShift(s.id, { breaks: [...(s.breaks || []), { id: uid(), start: s.clockIn, end: s.clockIn }] })}>
                                <Plus size={12} /> Add break
                              </Btn>
                            </div>
                            {(s.breaks || []).length === 0 ? (
                              <div className="text-xs" style={{ color: C.faint }}>No breaks on this shift.</div>
                            ) : (
                              (s.breaks || []).map((b) => (
                                <div key={b.id || b.start} className="flex items-end gap-2 flex-wrap mb-1">
                                  <Field label="Break start" w={170}>
                                    <input
                                      type="datetime-local" style={inputStyle} value={toLocalInput(b.start)}
                                      onChange={(e) => updateShift(s.id, { breaks: s.breaks.map((x) => (x === b ? { ...x, start: fromLocalInput(e.target.value) } : x)) })}
                                    />
                                  </Field>
                                  <Field label="Break end" w={170}>
                                    <input
                                      type="datetime-local" style={inputStyle} value={toLocalInput(b.end)}
                                      onChange={(e) => updateShift(s.id, { breaks: s.breaks.map((x) => (x === b ? { ...x, end: fromLocalInput(e.target.value) } : x)) })}
                                    />
                                  </Field>
                                  <button onClick={() => updateShift(s.id, { breaks: s.breaks.filter((x) => x !== b) })} className="opacity-40 hover:opacity-100 mb-2"><Trash2 size={15} /></button>
                                </div>
                              ))
                            )}
                          </div>

                          <Field label="Note">
                            <input style={inputStyle} value={s.note || ""} onChange={(e) => updateShift(s.id, { note: e.target.value })} placeholder="Why this was edited, anything worth recording…" />
                          </Field>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>
    );
  };

  /* ---- Payroll: one week, hours per person per day ---- */
  const PayrollView = () => {
    const start = weekStart(day);
    const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
    const weekShifts = shifts.filter((s) => s.clockIn && days.includes(localDay(s.clockIn)));
    // Driving to pay back this week, from the Driving screen. Kept apart
    // from clocked hours, since it's a reimbursement, not wages.
    const weekDrives = driveTrips(drives).filter((e) => days.includes(e.date));
    const driveFor = (person) => {
      const t = weekDrives.filter((e) => e.person === person);
      return { hours: t.reduce((a, e) => a + (Number(e.hours) || 0), 0), miles: t.reduce((a, e) => a + (Number(e.miles) || 0), 0), amount: t.reduce((a, e) => a + (Number(e.amount) || 0), 0) };
    };
    const anyDrives = weekDrives.length > 0;
    const people = [...new Set([...weekShifts.map((s) => s.person), ...weekDrives.map((e) => e.person)])].sort();
    const secFor = (person, d) =>
      weekShifts.filter((s) => s.person === person && localDay(s.clockIn) === d)
        .reduce((sum, s) => sum + shiftSeconds(s, now), 0);
    const weekTotal = weekShifts.reduce((sum, s) => sum + shiftSeconds(s, now), 0);

    const copyPayroll = () => {
      const lines = [["Person", ...days.map(dayLabel), "Total (h)", ...(anyDrives ? ["Driving (h)", "Miles", "Driving pay back ($)"] : [])].join("\t")];
      people.forEach((p) => {
        const daily = days.map((d) => hoursDecimal(secFor(p, d)).toFixed(2));
        const total = days.reduce((sum, d) => sum + secFor(p, d), 0);
        const dr = driveFor(p);
        lines.push([p, ...daily, hoursDecimal(total).toFixed(2), ...(anyDrives ? [dr.hours.toFixed(2), String(dr.miles), dr.amount.toFixed(2)] : [])].join("\t"));
      });
      navigator.clipboard?.writeText(lines.join("\n"));
    };

    return (
      <div>
        <div className="flex flex-wrap items-end gap-2 mb-4">
          <Field label="Week of" w={170}>
            <input type="date" style={inputStyle} value={day} onChange={(e) => setDay(e.target.value)} />
          </Field>
          <Btn onClick={() => setDay(addDays(day, -7))}>← Prev week</Btn>
          <Btn onClick={() => setDay(localToday())}>This week</Btn>
          <Btn onClick={() => setDay(addDays(day, 7))}>Next week →</Btn>
          <Btn onClick={copyPayroll}><ClipboardList size={13} /> Copy for payroll</Btn>
        </div>

        <div className="rounded-sm p-4 mb-3" style={{ background: C.ink, color: "#fff" }}>
          <div className="flex justify-between items-center flex-wrap gap-2">
            <span style={{ fontWeight: 800 }}>{dayLabel(start)} – {dayLabel(addDays(start, 6))}</span>
            <span style={{ fontFamily: MONO, fontSize: 22, fontWeight: 800 }}>{hoursDecimal(weekTotal).toFixed(2)}h</span>
          </div>
        </div>

        {people.length === 0 ? (
          <div className="rounded-sm p-8 text-center" style={{ background: C.panel, border: `1px dashed ${C.kraftDark}`, color: C.faint }}>
            No time logged this week.
          </div>
        ) : (
          <div className="rounded-sm overflow-x-auto" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <table className="w-full" style={{ borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ background: C.kraft }}>
                  <th className="text-left px-3 py-2" style={{ fontFamily: MONO, fontSize: 11, color: C.faint, whiteSpace: "nowrap" }}>PERSON</th>
                  {days.map((d) => (
                    <th key={d} className="px-2 py-2" style={{ fontFamily: MONO, fontSize: 11, color: d === localToday() ? C.ink : C.faint, whiteSpace: "nowrap" }}>
                      {dayLabel(d)}
                    </th>
                  ))}
                  <th className="px-3 py-2" style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>TOTAL</th>
                </tr>
              </thead>
              <tbody>
                {people.map((p) => {
                  const total = days.reduce((sum, d) => sum + secFor(p, d), 0);
                  return (
                    <tr key={p} style={{ borderTop: `1px solid ${C.kraft}` }}>
                      <td className="px-3 py-2" style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{p}</td>
                      {days.map((d) => {
                        const sec = secFor(p, d);
                        return (
                          <td key={d} className="px-2 py-2 text-center" style={{ fontFamily: MONO, color: sec ? C.ink : C.kraftDark }}>
                            {sec ? hoursDecimal(sec).toFixed(2) : "·"}
                          </td>
                        );
                      })}
                      <td className="px-3 py-2 text-right" style={{ fontFamily: MONO, fontWeight: 800, whiteSpace: "nowrap" }}>
                        {hoursDecimal(total).toFixed(2)}h
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {anyDrives && (
          <div className="rounded-sm mt-3 overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <div className="px-3 py-2 flex justify-between items-center" style={{ background: C.kraft }}>
              <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>DRIVING TO PAY BACK THIS WEEK</span>
              <span style={{ fontFamily: MONO, fontWeight: 800 }}>{money(weekDrives.reduce((a, e) => a + (Number(e.amount) || 0), 0))}</span>
            </div>
            {people.filter((p) => driveFor(p).amount > 0).map((p) => {
              const dr = driveFor(p);
              return (
                <div key={p} className="px-3 py-2 flex justify-between items-center text-sm" style={{ borderTop: `1px solid ${C.kraft}` }}>
                  <span style={{ fontWeight: 700 }}>{p} <span style={{ fontFamily: MONO, fontWeight: 400, color: C.faint }}>· {driveText(dr)}</span></span>
                  <span style={{ fontFamily: MONO, fontWeight: 800 }}>{money(dr.amount)}</span>
                </div>
              );
            })}
            <div className="px-3 py-1.5 text-xs" style={{ color: C.faint, borderTop: `1px solid ${C.kraft}` }}>A pay back, not wages. Mark it paid on the Driving page.</div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="max-w-3xl">
      <div className="flex flex-wrap gap-1 mb-4">
        {[["clock", "Clock", Timer], ["timesheet", "Timesheets", CalendarDays], ["payroll", "Payroll", ClipboardList], ["endofday", "End of day", ListChecks], ["driving", "Driving", Car], ["haul", "Trucks & dumps", Truck]].map(([id, label, Icon]) => (
          <button
            key={id} onClick={() => setView(id)}
            className="flex items-center gap-1.5 px-4 py-2 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: view === id ? C.ink : "transparent", color: view === id ? "#fff" : C.faint, border: `1px solid ${view === id ? C.ink : C.kraftDark}` }}
          >
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>

      {/* Called, not mounted as <ClockView />: these are rebuilt on every
          render, and the clock re-renders each second while anyone is
          clocked in. As components React would throw each one away and
          build it again every second, which shut the name dropdown while
          someone was picking from it. */}
      {view === "clock" && ClockView()}
      {view === "timesheet" && TimesheetView()}
      {view === "payroll" && PayrollView()}
      {view === "endofday" && (
        <EndOfDayView shifts={shifts} onShiftsChange={onChange} sortLog={sortLog || []} workOrders={workOrders || []}
          team={team} me={me || whoWorking} onAddTeamMember={onAddTeamMember}
          onUpdateSort={onUpdateSort} onPatchSort={onPatchSort} onOpenWO={onOpenWO} />
      )}
      {view === "driving" && (
        <DrivingView entries={drives} onChange={onDrivesChange} team={team}
          whoWorking={whoWorking} setWhoWorking={setWhoWorking} onAddTeamMember={onAddTeamMember} />
      )}
      {view === "haul" && (
        <TrucksDumpsView entries={haul} onChange={onHaulChange} team={team}
          whoWorking={whoWorking} setWhoWorking={setWhoWorking} onAddTeamMember={onAddTeamMember} />
      )}
    </div>
  );
}

/* ---------------- End of day ----------------
   The shift lead's check at the end of each day: who was on the clock,
   and who logged time on what, with the numbers. They read it over, fix
   anything that's off (someone who forgot to stop a clock), and tap
   Looks right. That's also the backstop for forgotten clock-outs: a
   clock still running, a shift never closed, or more work time than
   clock time shows up here in red the same day instead of on payday.

   A check is stored on the entry itself (checkedBy, checkedAt), so it
   needs nothing new in the database. Editing an entry clears its check. */
// The shop's today. today() is the UTC date, which flips at 4 pm here,
// right when the lead sits down to check the day.
const localToday = () => localDay(new Date().toISOString());
const EOD_LONG_SEC = 6 * 3600; // one stretch of work this long gets a second look

function EndOfDayView({ shifts, onShiftsChange, sortLog, workOrders, team, me, onAddTeamMember, onUpdateSort, onPatchSort, onOpenWO }) {
  const [day, setDay] = useState(localToday());
  // Whoever is signed in on this device, unless the lead picks their name.
  const [whoWorking, setWhoWorking] = useState(me || "");
  const [editing, setEditing] = useState(null);
  const isToday = day === localToday();
  const now = useNow(isToday);
  const woById = useMemo(() => Object.fromEntries(workOrders.map((w) => [w.id, w])), [workOrders]);

  const work = sortLog.filter((e) => (e.startedAt ? localDay(e.startedAt) : e.date) === day && (Number(e.seconds) || 0) > 0);
  const dayShifts = shifts.filter((s) => s.clockIn && localDay(s.clockIn) === day);
  const crewOf = (e) => (e.crew?.length ? e.crew : (e.by || "").split(" + ").filter(Boolean));
  // Clocks still going on an order. Only today: an old one still running
  // is on the order itself and shows up when they open it.
  const running = isToday ? workOrders.filter((w) => !w.archived).flatMap((w) => woSessions(w).map((c) => ({ wo: w, c }))) : [];

  const people = [...new Set([...dayShifts.map((s) => s.person), ...work.flatMap(crewOf)].filter(Boolean))].sort();
  const stamp = () => ({ checkedBy: whoWorking, checkedAt: new Date().toISOString() });
  const checkWork = (ids) => whoWorking && onPatchSort?.(ids, stamp());
  const uncheckWork = (id) => onPatchSort?.([id], { checkedBy: "", checkedAt: "" });
  const checkShifts = (ids) => whoWorking && onShiftsChange(shifts.map((s) => (ids.includes(s.id) ? { ...s, ...stamp() } : s)));
  const uncheckShift = (id) => onShiftsChange(shifts.map((s) => (s.id === id ? { ...s, checkedBy: "", checkedAt: "" } : s)));

  const total = work.length + dayShifts.length;
  const done = work.filter((e) => e.checkedBy).length + dayShifts.filter((s) => s.checkedBy).length;
  const woLabel = (e) => {
    const w = woById[e.workOrderId];
    return w ? `${w.number}${w.customerName ? ` · ${w.customerName}` : ""}` : e.workOrderNumber || (e.runNumber ? `Run ${e.runNumber}` : "No order");
  };
  const shiftDay = (d) => new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
  const moveDay = (n) => { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); setDay(localDay(d.toISOString())); };

  const Flag = ({ children }) => (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs" style={{ background: "#F6E0DA", color: C.redwood, fontFamily: MONO, fontWeight: 700 }}>
      <AlertTriangle size={11} /> {children}
    </span>
  );
  const CheckBtn = ({ item, onCheck, onUncheck }) => item.checkedBy ? (
    <button onClick={onUncheck} title="Tap to undo" className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-sm"
      style={{ fontFamily: MONO, background: "#E3EEDC", color: C.moss, fontWeight: 700 }}>
      <Check size={12} /> {item.checkedBy}
    </button>
  ) : (
    <Btn kind="moss" disabled={!whoWorking} onClick={onCheck}><Check size={13} /> Looks right</Btn>
  );

  return (
    <div>
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex items-center gap-2 flex-wrap mb-3">
          <Btn onClick={() => moveDay(-1)}><ChevronLeft size={14} /></Btn>
          <input type="date" style={{ ...inputStyle, width: "auto" }} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
          <Btn onClick={() => moveDay(1)} disabled={isToday}><ChevronRight size={14} /></Btn>
          {!isToday && <Btn onClick={() => setDay(localToday())}>Today</Btn>}
          <span className="flex-1" />
          <span style={{ fontFamily: MONO, fontSize: 12, color: done === total && total ? C.moss : C.faint, fontWeight: 700 }}>
            {total ? `${done} of ${total} checked` : ""}
          </span>
        </div>
        <div style={{ fontWeight: 800, fontSize: 18 }}>{shiftDay(day)}</div>
        <div className="text-sm mt-1" style={{ color: C.faint }}>
          Read each line. If it's right, tap Looks right. If it's off, tap Edit and fix it first.
        </div>
        <div className="mt-3 max-w-xs">
          <Field label="Shift lead checking">
            <WhoSelect team={team} current={whoWorking} onChange={setWhoWorking} onAddMember={onAddTeamMember} />
          </Field>
          {!whoWorking && <div className="text-xs mt-1" style={{ color: C.redwood }}>Pick your name to check lines off.</div>}
        </div>
      </div>

      {running.length > 0 && (
        <div className="rounded-sm p-4 mb-4" style={{ background: "#FBEFEA", border: `1px solid ${C.redwood}` }}>
          <div className="flex items-center gap-1.5 mb-2" style={{ fontWeight: 800, color: C.redwood }}>
            <AlertTriangle size={15} /> Clocks still going on orders ({running.length})
          </div>
          <div className="text-sm mb-2" style={{ color: C.ink }}>Before everyone leaves, each of these should be stopped and logged, or still really be going.</div>
          {running.map(({ wo, c }) => (
            <div key={`${wo.id}-${c.id}`} className="flex items-center gap-2 flex-wrap py-1.5" style={{ borderTop: `1px solid ${C.kraft}` }}>
              <span style={{ fontFamily: MONO, fontWeight: 800, color: c.runningSince ? C.moss : C.gold, minWidth: 64 }}>
                {c.runningSince ? "● " : "❚❚ "}{fmtDuration(sessionWallSec(c, now)).slice(0, 5)}
              </span>
              <span className="flex-1 min-w-0 text-sm">
                <b>{(c.crew || []).join(" + ") || "No name"}</b> · {sessionJobsLabel(c)} · {wo.number}
                {c.runningSince && <span style={{ color: C.faint }}> · since {fmtClock(c.runningSince)}</span>}
              </span>
              {onOpenWO && <Btn onClick={() => onOpenWO(wo.id)}>Open order</Btn>}
            </div>
          ))}
        </div>
      )}

      {people.length === 0 ? (
        <div className="rounded-sm p-6 text-center text-sm" style={{ background: C.panel, border: `1px solid ${C.kraftDark}`, color: C.faint }}>
          Nobody clocked in or logged work on this day.
        </div>
      ) : people.map((p) => {
        const mineShifts = dayShifts.filter((s) => s.person === p).sort((a, b) => String(a.clockIn).localeCompare(String(b.clockIn)));
        const mineWork = work.filter((e) => crewOf(e).includes(p)).sort((a, b) => (workStart(a) || 0) - (workStart(b) || 0));
        const clockSec = mineShifts.reduce((t, s) => t + shiftSeconds(s, now), 0);
        const workSec = mineWork.reduce((t, e) => t + (Number(e.seconds) || 0), 0);
        const openShift = mineShifts.some((s) => !s.clockOut);
        const lastOut = mineShifts.filter((s) => s.clockOut).map((s) => new Date(s.clockOut).getTime()).sort().pop();
        const unchecked = [...mineWork.filter((e) => !e.checkedBy).map((e) => e.id)];
        const uncheckedShifts = mineShifts.filter((s) => !s.checkedBy).map((s) => s.id);
        return (
          <div key={p} className="rounded-sm overflow-hidden mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <div className="px-4 py-3 flex items-center gap-3 flex-wrap" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
              <span style={{ fontWeight: 800, fontSize: 16 }}>{p}</span>
              <span style={{ fontFamily: MONO, fontSize: 12, color: C.faint }}>
                clock {fmtDuration(clockSec).slice(0, 5)} · work logged {fmtDuration(workSec).slice(0, 5)}
              </span>
              {mineShifts.length > 0 && workSec > clockSec + 15 * 60 && <Flag>more work than clock time</Flag>}
              {mineShifts.length === 0 && <Flag>logged work, never clocked in</Flag>}
              <span className="flex-1" />
              {(unchecked.length + uncheckedShifts.length) > 1 && (
                <Btn disabled={!whoWorking} onClick={() => { checkWork(unchecked); checkShifts(uncheckedShifts); }}><Check size={13} /> All of {p}'s look right</Btn>
              )}
            </div>

            {mineShifts.map((s) => (
              <div key={s.id} className="px-4 py-2 flex items-center gap-x-3 gap-y-1 flex-wrap text-sm" style={{ borderBottom: `1px solid ${C.kraft}` }}>
                <Clock size={14} style={{ color: C.faint }} />
                <span className="flex-1 min-w-0">
                  On the clock <b style={{ fontFamily: MONO }}>{fmtClock(s.clockIn)} to {s.clockOut ? fmtClock(s.clockOut) : "still in"}</b>
                  {(s.breaks || []).length > 0 && <span style={{ color: C.faint }}> · {(s.breaks || []).length} break</span>}
                  {" "}{!s.clockOut && (isToday ? <Flag>not clocked out</Flag> : <Flag>never clocked out</Flag>)}
                  {s.clockOut && shiftSeconds(s) > 11 * 3600 && <Flag>over 11 hours</Flag>}
                  {shiftLunchSeconds(s, now) > 0 && <span style={{ color: C.faint }}> · 30 min lunch off</span>}
                  {s.selfOk && <span style={{ color: C.moss, fontWeight: 700 }}> · {p} says it looks right</span>}
                  {s.selfIssue && <> <Flag>{p} says: {s.selfIssue}</Flag></>}
                </span>
                <span style={{ fontFamily: MONO, fontWeight: 800 }}>{fmtDuration(shiftSeconds(s, now)).slice(0, 5)}</span>
                <CheckBtn item={s} onCheck={() => checkShifts([s.id])} onUncheck={() => uncheckShift(s.id)} />
              </div>
            ))}
            {mineShifts.length > 0 && (
              <div className="px-4 py-1 text-xs" style={{ color: C.faint, borderBottom: `1px solid ${C.kraft}` }}>
                Clock times are fixed on the Timesheets page.
              </div>
            )}

            {mineWork.length === 0 ? (
              <div className="px-4 py-3 text-sm" style={{ color: C.faint }}>No work logged on any order.</div>
            ) : mineWork.map((e) => {
              const st = workStart(e), en = workEnd(e);
              const long = (Number(e.seconds) || 0) >= EOD_LONG_SEC;
              const pastOut = !openShift && lastOut && en && en.getTime() > lastOut + 15 * 60 * 1000;
              const boards = Number(e.inboundBoards ?? e.rawBoards) || 0;
              const others = crewOf(e).filter((n) => n !== p);
              const key = `${p}-${e.id}`;
              return (
                <div key={e.id} style={{ borderBottom: `1px solid ${C.kraft}` }}>
                  <div className="px-4 py-2 flex items-center gap-x-3 gap-y-1 flex-wrap text-sm">
                    <Timer size={14} style={{ color: C.moss }} />
                    <span className="flex-1 min-w-0" style={{ overflowWrap: "anywhere" }}>
                      <b>{stepLabel(e.step || "sorting")}</b> on{" "}
                      {e.workOrderId && woById[e.workOrderId] && onOpenWO
                        ? <button className="underline" onClick={() => onOpenWO(e.workOrderId)}>{woLabel(e)}</button>
                        : woLabel(e)}
                      <span style={{ fontFamily: MONO, color: C.faint }}> · {st ? fmtClock(st.toISOString()) : "?"} to {en ? fmtClock(en.toISOString()) : "?"}</span>
                      {boards > 0 && <span style={{ color: C.faint }}> · {num(boards)} boards</span>}
                      {others.length > 0 && <span style={{ color: C.faint }}> · with {others.join(", ")}</span>}
                      {" "}{long && <Flag>long stretch, forgot to stop?</Flag>}
                      {" "}{pastOut && <Flag>runs past clock out</Flag>}
                    </span>
                    <span style={{ fontFamily: MONO, fontWeight: 800 }}>{fmtDuration(Number(e.seconds) || 0).slice(0, 5)}</span>
                    {onUpdateSort && editing !== key && (
                      <button onClick={() => setEditing(key)} className="flex items-center gap-1 text-xs px-2 py-1 rounded-sm" style={{ fontFamily: MONO, border: `1px solid ${C.kraftDark}` }}>
                        <Pencil size={12} /> Edit
                      </button>
                    )}
                    <CheckBtn item={e} onCheck={() => checkWork([e.id])} onUncheck={() => uncheckWork(e.id)} />
                  </div>
                  {editing === key && (
                    <WorkTimeEditor entry={e} team={team} onAddTeamMember={onAddTeamMember}
                      onSave={(patch) => { onUpdateSort(e, { ...e, ...patch }); setEditing(null); }}
                      onCancel={() => setEditing(null)} />
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

/* ---------------- SOPs ----------------
   How we do things, written down. One list holds it all, row by row:
   - kind "section": a heading like "Building units"
   - kind "sop": one procedure inside a section (title and text)
   Anyone can add or edit. The text is plain: a line starting "## " is a
   heading, "1. " a numbered step, "- " a bullet, and a blank line starts
   a new paragraph. Each SOP shows who changed it last and when. */
function SopText({ text }) {
  const blocks = [];
  String(text || "").split("\n").forEach((raw) => {
    const line = raw.trimEnd();
    const last = blocks[blocks.length - 1];
    const step = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!line.trim()) blocks.push({ t: "gap" });
    else if (line.startsWith("## ")) blocks.push({ t: "h", text: line.slice(3) });
    else if (step) { if (last?.t === "ol") last.items.push(step[2]); else blocks.push({ t: "ol", start: Number(step[1]), items: [step[2]] }); }
    else if (bullet) { if (last?.t === "ul") last.items.push(bullet[1]); else blocks.push({ t: "ul", items: [bullet[1]] }); }
    else if (last?.t === "p") last.text += ` ${line.trim()}`;
    else blocks.push({ t: "p", text: line.trim() });
  });
  return (
    <div className="space-y-2" style={{ fontSize: 15, lineHeight: 1.5 }}>
      {blocks.map((b, i) => {
        if (b.t === "gap") return null;
        if (b.t === "h") return <div key={i} style={{ fontWeight: 800, fontSize: 16, marginTop: 14 }}>{b.text}</div>;
        if (b.t === "ol") return <ol key={i} start={b.start} className="space-y-1" style={{ paddingLeft: 22, listStyle: "decimal" }}>{b.items.map((x, j) => <li key={j}>{x}</li>)}</ol>;
        if (b.t === "ul") return <ul key={i} className="space-y-1" style={{ paddingLeft: 20, listStyle: "disc" }}>{b.items.map((x, j) => <li key={j}>{x}</li>)}</ul>;
        return <p key={i}>{b.text}</p>;
      })}
    </div>
  );
}

function SopsTab({ rows, onChange, me }) {
  const [openId, setOpenId] = useState(null);
  const [editing, setEditing] = useState(null); // { id, title, body, sectionId } or { id, section: true, title }
  const sections = rows.filter((r) => r.kind === "section").sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.title).localeCompare(String(b.title)));
  const sopsIn = (sid) => rows.filter((r) => r.kind === "sop" && r.sectionId === sid).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.title).localeCompare(String(b.title)));
  const stamp = () => ({ updatedAt: new Date().toISOString(), updatedBy: me || "" });
  const open = rows.find((r) => r.id === openId && r.kind === "sop");

  const saveEdit = () => {
    const e = editing;
    const title = e.title.trim();
    if (!title) return;
    if (rows.some((r) => r.id === e.id)) onChange(rows.map((r) => (r.id === e.id ? { ...r, title, ...(e.section ? {} : { body: e.body, sectionId: e.sectionId }), ...stamp() } : r)));
    else onChange([...rows, e.section
      ? { id: e.id, kind: "section", title, order: sections.length, ...stamp() }
      : { id: e.id, kind: "sop", sectionId: e.sectionId, title, body: e.body, order: sopsIn(e.sectionId).length, ...stamp() }]);
    if (!e.section) setOpenId(e.id);
    setEditing(null);
  };
  const remove = (r) => {
    const kids = r.kind === "section" ? sopsIn(r.id) : [];
    if (kids.length) { alert(`Move or delete the ${kids.length} SOP${kids.length === 1 ? "" : "s"} in "${r.title}" first.`); return; }
    if (!confirm(`Delete "${r.title}"?`)) return;
    onChange(rows.filter((x) => x.id !== r.id));
    if (openId === r.id) setOpenId(null);
    setEditing(null);
  };

  if (editing) {
    const e = editing;
    const isNew = !rows.some((r) => r.id === e.id);
    return (
      <div className="max-w-3xl">
        <div className="flex items-center justify-between mb-3">
          <div style={{ fontWeight: 800, fontSize: 20 }}>{isNew ? (e.section ? "New section" : "New SOP") : (e.section ? "Edit section" : "Edit SOP")}</div>
          <Btn onClick={() => setEditing(null)}><X size={14} /> Cancel</Btn>
        </div>
        <div className="rounded-sm p-4 space-y-3" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
          <Field label={e.section ? "Section name" : "Title"}>
            <input style={inputStyle} autoFocus value={e.title} onChange={(x) => setEditing({ ...e, title: x.target.value })} placeholder={e.section ? "Building units" : "How the unit labels are set up"} />
          </Field>
          {!e.section && (
            <>
              <Field label="Section">
                <select style={inputStyle} value={e.sectionId} onChange={(x) => setEditing({ ...e, sectionId: x.target.value })}>
                  {sections.map((sec) => <option key={sec.id} value={sec.id}>{sec.title}</option>)}
                </select>
              </Field>
              <Field label="Steps and notes">
                <textarea style={{ ...inputStyle, minHeight: 360, fontFamily: MONO, fontSize: 13, lineHeight: 1.5 }} value={e.body} onChange={(x) => setEditing({ ...e, body: x.target.value })} />
              </Field>
              <div className="text-xs" style={{ color: C.faint }}>
                Start a line with "1." for a numbered step, "-" for a bullet, or "## " for a heading. Leave a blank line between paragraphs.
              </div>
            </>
          )}
          <div className="flex gap-2 flex-wrap">
            <Btn kind="primary" disabled={!e.title.trim()} onClick={saveEdit}><Check size={14} /> Save</Btn>
            {!isNew && <Btn onClick={() => remove(rows.find((r) => r.id === e.id))}><Trash2 size={14} /> Delete</Btn>}
          </div>
        </div>
      </div>
    );
  }

  if (open) {
    const sec = sections.find((x) => x.id === open.sectionId);
    return (
      <div className="max-w-3xl">
        <button className="mb-3 text-sm flex items-center gap-1" style={{ color: C.faint }} onClick={() => setOpenId(null)}><ChevronLeft size={15} /> All SOPs</button>
        <div className="rounded-sm p-5" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
          <div className="flex items-start justify-between gap-3 mb-1">
            <div>
              <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint, letterSpacing: "0.08em" }}>{(sec?.title || "").toUpperCase()}</div>
              <div style={{ fontWeight: 800, fontSize: 22, lineHeight: 1.2 }}>{open.title}</div>
            </div>
            <Btn onClick={() => setEditing({ id: open.id, title: open.title, body: open.body || "", sectionId: open.sectionId })}><Pencil size={14} /> Edit</Btn>
          </div>
          {open.updatedAt && <div className="text-xs mb-4" style={{ color: C.faint }}>Last changed {eqDay(localDay(open.updatedAt))}{open.updatedBy ? ` by ${open.updatedBy}` : ""}</div>}
          {open.body ? <SopText text={open.body} /> : <div className="text-sm" style={{ color: C.faint }}>Nothing written yet. Tap Edit to add the steps.</div>}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl">
      <div className="flex items-center justify-between gap-2 mb-1 flex-wrap">
        <div style={{ fontWeight: 800, fontSize: 20 }}>SOPs</div>
        <Btn onClick={() => setEditing({ id: uid(), section: true, title: "" })}><Plus size={14} /> New section</Btn>
      </div>
      <div className="text-sm mb-4" style={{ color: C.faint }}>How we do things here, step by step. Anyone can add to these or fix them.</div>
      {sections.length === 0 && <div className="text-sm py-8 text-center" style={{ color: C.faint }}>No sections yet. Start with New section.</div>}
      <div className="space-y-4">
        {sections.map((sec) => (
          <div key={sec.id} className="rounded-sm" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
            <div className="flex items-center justify-between gap-2 px-4 py-3" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <div style={{ fontWeight: 800, fontSize: 16 }}>{sec.title}</div>
              <div className="flex gap-2">
                <button className="text-xs underline" style={{ color: C.faint }} onClick={() => setEditing({ id: sec.id, section: true, title: sec.title })}>Rename</button>
                <Btn onClick={() => setEditing({ id: uid(), title: "", body: "", sectionId: sec.id })}><Plus size={14} /> Add SOP</Btn>
              </div>
            </div>
            {sopsIn(sec.id).length === 0 ? (
              <div className="px-4 py-3 text-sm" style={{ color: C.faint }}>No SOPs in this section yet.</div>
            ) : sopsIn(sec.id).map((sop) => (
              <button key={sop.id} onClick={() => setOpenId(sop.id)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-2 hover:opacity-80" style={{ borderTop: `1px solid ${C.kraft}` }}>
                <span style={{ fontWeight: 600 }}>{sop.title}</span>
                <ChevronRight size={16} style={{ color: C.faint }} />
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------------- Vehicles & equipment ----------------
   The trucks, trailers, forklift and big shop machines, and what's been
   done to each. One list holds it all, row by row:
   - kind "unit": a vehicle or machine (name, plate or serial, meter)
   - kind "service": work done (date, who did it, what, cost, receipt photos)
   - kind "problem": something wrong, reported by anyone, open until fixed
   - kind "rule": a service schedule ("oil every 5,000 mi", "registration
     every 12 months"). It counts from the last service logged against it.
   Rows instead of one record per vehicle, so two people logging on the
   same truck at once both keep their entry. */
const EQ_METERS = { mi: "miles", hr: "hours", "": "no meter" };
const eqDay = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "");
const eqAddMonths = (d, n) => { const x = new Date(`${d}T12:00:00`); x.setMonth(x.getMonth() + Number(n)); return localDay(x.toISOString()); };

// Where a schedule stands: when it's next due and whether that's soon.
function eqRuleStatus(rule, unit, services) {
  const last = services.filter((sv) => sv.ruleId === rule.id).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
  if (rule.per === "months") {
    const from = last?.date || rule.fromDate;
    if (!from) return { label: "never done", state: "due" };
    const next = eqAddMonths(from, rule.every);
    const days = Math.round((new Date(`${next}T12:00:00`) - new Date(`${localToday()}T12:00:00`)) / 86400000);
    return { next, label: days < 0 ? `${-days} days overdue` : days === 0 ? "due today" : `due ${eqDay(next)}`, state: days <= 0 ? "due" : days <= 30 ? "soon" : "ok" };
  }
  const from = Number(last?.meter ?? rule.fromMeter);
  const now = Number(unit.meter);
  if (!Number.isFinite(from) || !Number.isFinite(now) || unit.meter === "" || unit.meter == null) return { label: "set the current reading", state: "ok" };
  const left = from + Number(rule.every) - now;
  return { label: left <= 0 ? `${num(-left)} ${rule.per} overdue` : `${num(left)} ${rule.per} to go`, state: left <= 0 ? "due" : left <= Number(rule.every) * 0.1 ? "soon" : "ok" };
}

function EquipmentTab({ rows, onChange, team, me, onAddTeamMember }) {
  const list = rows || [];
  const units = list.filter((r) => r.kind === "unit" && !r.archived).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "vehicle" ? -1 : 1));
  const [openId, setOpenId] = useState(null);
  const [adding, setAdding] = useState(false);
  const open = units.find((u) => u.id === openId);
  const add = (row) => onChange([{ id: uid(), at: new Date().toISOString(), ...row }, ...list]);
  const patch = (id, p) => onChange(list.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const remove = (id) => onChange(list.filter((r) => r.id !== id));
  const of = (u, kind) => list.filter((r) => r.kind === kind && r.unitId === u.id);
  const statusOf = (u) => {
    const problems = of(u, "problem").filter((r) => !r.fixedAt).length;
    const svc = of(u, "service");
    const rules = of(u, "rule").map((r) => eqRuleStatus(r, u, svc));
    const last = svc.map((x) => x.date).sort().pop();
    return { problems, due: rules.filter((r) => r.state === "due").length, soon: rules.filter((r) => r.state === "soon").length, last };
  };

  if (open) return <EquipmentDetail unit={open} list={list} of={of} add={add} patch={patch} remove={remove} team={team} me={me} onAddTeamMember={onAddTeamMember} onBack={() => setOpenId(null)} />;

  return (
    <div className="max-w-4xl">
      <div className="flex items-center gap-2 flex-wrap mb-4">
        <div style={{ fontWeight: 800, fontSize: 20 }}>Vehicles & equipment</div>
        <span className="flex-1" />
        <Btn kind="primary" onClick={() => setAdding(!adding)}><Plus size={14} /> Add one</Btn>
      </div>
      {adding && <EquipmentUnitForm onSave={(u) => { add({ kind: "unit", ...u }); setAdding(false); }} onCancel={() => setAdding(false)} />}
      {units.length === 0 && !adding && (
        <div className="rounded-sm p-6 text-center text-sm" style={{ background: C.panel, border: `1px solid ${C.kraftDark}`, color: C.faint }}>Nothing here yet. Add the first vehicle or machine.</div>
      )}
      {[["vehicle", "Vehicles"], ["machine", "Shop machines"]].map(([type, label]) => {
        const these = units.filter((u) => (u.type || "machine") === type);
        if (!these.length) return null;
        return (
          <div key={type} className="mb-5">
            <div className="text-xs mb-2" style={{ fontFamily: MONO, color: C.faint, letterSpacing: "0.08em" }}>{label.toUpperCase()}</div>
            <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))" }}>
              {these.map((u) => {
                const st = statusOf(u);
                return (
                  <button key={u.id} onClick={() => setOpenId(u.id)} className="text-left rounded-sm p-3"
                    style={{ background: C.panel, border: `1px solid ${st.problems || st.due ? C.redwood : C.kraftDark}` }}>
                    <div className="flex items-center gap-1.5" style={{ fontWeight: 800 }}>
                      {type === "vehicle" ? <Truck size={15} /> : <Wrench size={15} />} {u.name}
                    </div>
                    <div className="text-xs mt-1" style={{ fontFamily: MONO, color: C.faint }}>
                      {u.meterUnit && u.meter !== "" && u.meter != null ? `${num(u.meter)} ${EQ_METERS[u.meterUnit]} · ` : ""}
                      {st.last ? `last service ${eqDay(st.last)}` : "no service logged"}
                    </div>
                    <div className="flex flex-wrap gap-1 mt-2">
                      {st.problems > 0 && <EqChip tone="bad">{st.problems} open problem{st.problems > 1 ? "s" : ""}</EqChip>}
                      {st.due > 0 && <EqChip tone="bad">{st.due} service due</EqChip>}
                      {st.soon > 0 && <EqChip tone="warn">{st.soon} due soon</EqChip>}
                      {!st.problems && !st.due && !st.soon && <EqChip tone="ok">all good</EqChip>}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const EqChip = ({ tone, children }) => (
  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs" style={{
    fontFamily: MONO, fontWeight: 700,
    background: tone === "bad" ? "#F6E0DA" : tone === "warn" ? "#F6EBCF" : "#E3EEDC",
    color: tone === "bad" ? C.redwood : tone === "warn" ? "#8A6A12" : C.moss,
  }}>{tone === "bad" && <AlertTriangle size={11} />}{children}</span>
);

function EquipmentUnitForm({ unit, onSave, onCancel }) {
  const [f, setF] = useState({ name: "", type: "vehicle", meterUnit: "mi", meter: "", plate: "", serial: "", notes: "", ...(unit || {}) });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Name" required><input style={inputStyle} value={f.name} onChange={set("name")} placeholder="93 Allison flatbed" /></Field>
        <Field label="Kind">
          <select style={inputStyle} value={f.type} onChange={set("type")}><option value="vehicle">Vehicle or trailer</option><option value="machine">Shop machine</option></select>
        </Field>
        <Field label="Meter">
          <select style={inputStyle} value={f.meterUnit} onChange={set("meterUnit")}>
            <option value="mi">Miles (odometer)</option><option value="hr">Hours (hour meter)</option><option value="">No meter</option>
          </select>
        </Field>
        {f.meterUnit && <Field label={`Current ${EQ_METERS[f.meterUnit]}`}><input type="number" style={inputStyle} value={f.meter} onChange={set("meter")} /></Field>}
        <Field label="Plate"><input style={inputStyle} value={f.plate} onChange={set("plate")} /></Field>
        <Field label="VIN or serial"><input style={inputStyle} value={f.serial} onChange={set("serial")} /></Field>
      </div>
      <div className="mt-3"><Field label="Notes"><textarea rows={2} style={inputStyle} value={f.notes} onChange={set("notes")} placeholder="Oil type, tire size, quirks" /></Field></div>
      <div className="flex gap-2 mt-3">
        <Btn kind="primary" disabled={!f.name.trim()} onClick={() => onSave({ ...f, name: f.name.trim(), meter: f.meterUnit && f.meter !== "" ? Number(f.meter) : "" })}><Check size={13} /> Save</Btn>
        <Btn onClick={onCancel}>Cancel</Btn>
      </div>
    </div>
  );
}

// Log or fix a piece of work on one vehicle or machine.
function EquipmentServiceForm({ unit, rules, entry, me, onSave, onCancel }) {
  const [f, setF] = useState({ date: localToday(), what: "", doneBy: "", cost: "", meter: unit.meter ?? "", ruleId: "", note: "", photos: [], ...(entry || {}) });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const addPhotos = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length) return;
    setBusy(true);
    try { const added = await Promise.all(files.map(photoFromFile)); setF((x) => ({ ...x, photos: [...(x.photos || []), ...added] })); }
    catch { window.alert("Couldn't read that photo. Try another one."); }
    finally { setBusy(false); }
  };
  return (
    <div className="rounded-sm p-4 mb-4" style={{ background: C.paper, border: `1px solid ${C.kraftDark}` }}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="What was done" required><input style={inputStyle} value={f.what} onChange={set("what")} placeholder="Oil change, new tires, repair" /></Field>
        <Field label="Date"><input type="date" style={inputStyle} value={f.date} onChange={set("date")} /></Field>
        <Field label="Done by"><input style={inputStyle} value={f.doneBy} onChange={set("doneBy")} placeholder="Carl (mechanic), Leo, shop name" /></Field>
        <Field label="Total cost ($)"><input type="number" style={inputStyle} value={f.cost} onChange={set("cost")} /></Field>
        {unit.meterUnit && <Field label={`${EQ_METERS[unit.meterUnit]} at the time`}><input type="number" style={inputStyle} value={f.meter} onChange={set("meter")} /></Field>}
        {rules.length > 0 && (
          <Field label="Counts as scheduled">
            <select style={inputStyle} value={f.ruleId} onChange={set("ruleId")}>
              <option value="">No, just this</option>
              {rules.map((r) => <option key={r.id} value={r.id}>{r.what}</option>)}
            </select>
          </Field>
        )}
      </div>
      <div className="mt-3"><Field label="Details"><textarea rows={5} style={inputStyle} value={f.note} onChange={set("note")} placeholder="Line by line: hours, parts, what was found" /></Field></div>
      <div className="flex flex-wrap gap-2 items-center mt-3">
        {(f.photos || []).map((ph) => (
          <div key={ph.id} className="relative" style={{ width: 64, height: 64 }}>
            <img src={photoSrc(ph)} alt="" className="w-full h-full object-cover rounded-sm" style={{ border: `1px solid ${C.kraftDark}` }} />
            <button onClick={() => setF({ ...f, photos: f.photos.filter((x) => x.id !== ph.id) })} className="absolute -top-1.5 -right-1.5 rounded-full flex items-center justify-center" style={{ width: 20, height: 20, background: C.ink, color: "#fff" }} title="Remove photo"><X size={12} /></button>
          </div>
        ))}
        <label className="flex items-center gap-1.5 rounded-sm cursor-pointer" style={{ padding: "6px 10px", border: `1px dashed ${C.kraftDark}`, color: C.faint, fontSize: 12, fontWeight: 700 }}>
          <Camera size={14} /> {busy ? "Uploading…" : "Add receipt or photo"}
          <input type="file" accept="image/*" multiple hidden onChange={addPhotos} disabled={busy} />
        </label>
      </div>
      <div className="flex gap-2 mt-3">
        <Btn kind="primary" disabled={!f.what.trim() || busy} onClick={() => onSave({
          ...f, what: f.what.trim(), cost: f.cost === "" ? "" : Number(f.cost), meter: f.meter === "" ? "" : Number(f.meter),
          loggedBy: entry?.loggedBy || me || "",
        })}><Check size={13} /> Save</Btn>
        <Btn onClick={onCancel}>Cancel</Btn>
      </div>
    </div>
  );
}

function EquipmentDetail({ unit, of, add, patch, remove, team, me, onAddTeamMember, onBack }) {
  const [mode, setMode] = useState(null); // "edit" | "service" | "problem" | "rule" | service id being edited
  const [problem, setProblem] = useState("");
  const [rule, setRule] = useState({ what: "", every: "", per: unit.meterUnit === "hr" ? "hr" : unit.meterUnit === "mi" ? "mi" : "months" });
  const [reading, setReading] = useState("");
  const [viewing, setViewing] = useState(null);
  useBackLayer(true, onBack);
  const services = of(unit, "service").sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.at).localeCompare(String(a.at)));
  const problems = of(unit, "problem").sort((a, b) => (!!a.fixedAt - !!b.fixedAt) || String(b.at).localeCompare(String(a.at)));
  const rules = of(unit, "rule");
  const spent = services.reduce((t, x) => t + (Number(x.cost) || 0), 0);
  const thisYear = String(new Date().getFullYear());
  const spentYear = services.filter((x) => String(x.date).startsWith(thisYear)).reduce((t, x) => t + (Number(x.cost) || 0), 0);
  // A service at a higher reading moves the meter forward too.
  const saveService = (row, existing) => {
    if (existing) patch(existing.id, row); else add({ kind: "service", unitId: unit.id, ...row });
    if (unit.meterUnit && row.meter !== "" && Number(row.meter) > (Number(unit.meter) || 0)) patch(unit.id, { meter: Number(row.meter) });
    setMode(null);
  };
  const panel = { background: C.panel, border: `1px solid ${C.kraftDark}` };
  const head = (icon, label, btn) => (
    <div className="px-4 py-3 flex items-center gap-2 flex-wrap" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
      <span className="flex items-center gap-1.5" style={{ fontWeight: 800 }}>{icon} {label}</span>
      <span className="flex-1" />{btn}
    </div>
  );

  return (
    <div className="max-w-3xl">
      <div className="flex items-center gap-2 flex-wrap mb-3">
        <Btn onClick={onBack}><ChevronLeft size={14} /> All vehicles</Btn>
      </div>
      {mode === "edit" ? (
        <EquipmentUnitForm unit={unit} onSave={(u) => { patch(unit.id, u); setMode(null); }} onCancel={() => setMode(null)} />
      ) : (
        <div className="rounded-sm p-4 mb-4" style={panel}>
          <div className="flex items-start gap-2 flex-wrap">
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2" style={{ fontWeight: 800, fontSize: 20 }}>{unit.type === "vehicle" ? <Truck size={18} /> : <Wrench size={18} />} {unit.name}</div>
              <div className="text-sm mt-1" style={{ color: C.faint }}>
                {[unit.plate && `Plate ${unit.plate}`, unit.serial && `VIN/serial ${unit.serial}`].filter(Boolean).join(" · ")}
              </div>
              {unit.notes && <div className="text-sm mt-2" style={{ whiteSpace: "pre-wrap" }}>{unit.notes}</div>}
            </div>
            <Btn onClick={() => setMode("edit")}><Pencil size={13} /> Edit</Btn>
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2 mt-3 items-end">
            {unit.meterUnit && (
              <div>
                <div className="text-xs" style={{ fontFamily: MONO, color: C.faint }}>{EQ_METERS[unit.meterUnit].toUpperCase()}</div>
                <div className="flex items-center gap-2">
                  <span style={{ fontFamily: MONO, fontWeight: 800, fontSize: 18 }}>{unit.meter !== "" && unit.meter != null ? num(unit.meter) : "not set"}</span>
                  <input type="number" placeholder="new reading" style={{ ...inputStyle, width: 120 }} value={reading} onChange={(e) => setReading(e.target.value)} />
                  <Btn disabled={reading === ""} onClick={() => { patch(unit.id, { meter: Number(reading), meterAt: new Date().toISOString() }); setReading(""); }}>Update</Btn>
                </div>
              </div>
            )}
            <div>
              <div className="text-xs" style={{ fontFamily: MONO, color: C.faint }}>SPENT</div>
              <div style={{ fontFamily: MONO, fontWeight: 800, fontSize: 18 }}>{money(spentYear)} <span style={{ fontSize: 12, fontWeight: 400, color: C.faint }}>this year · {money(spent)} all time</span></div>
            </div>
          </div>
        </div>
      )}

      <div className="rounded-sm overflow-hidden mb-4" style={panel}>
        {head(<AlertTriangle size={15} />, "Problems", mode !== "problem" && <Btn onClick={() => setMode("problem")}><Plus size={13} /> Report a problem</Btn>)}
        {mode === "problem" && (
          <div className="px-4 py-3 flex gap-2 flex-wrap" style={{ borderBottom: `1px solid ${C.kraft}` }}>
            <input autoFocus style={{ ...inputStyle, flex: 1, minWidth: 200 }} value={problem} onChange={(e) => setProblem(e.target.value)} placeholder="Brakes feel soft, leaking oil..." />
            <Btn kind="primary" disabled={!problem.trim()} onClick={() => { add({ kind: "problem", unitId: unit.id, text: problem.trim(), by: me || "" }); setProblem(""); setMode(null); }}>Save</Btn>
            <Btn onClick={() => setMode(null)}>Cancel</Btn>
          </div>
        )}
        {problems.length === 0 ? <div className="px-4 py-3 text-sm" style={{ color: C.faint }}>Nothing reported.</div> : problems.map((x) => (
          <div key={x.id} className="px-4 py-2 flex items-center gap-3 flex-wrap text-sm" style={{ borderBottom: `1px solid ${C.kraft}`, opacity: x.fixedAt ? 0.55 : 1 }}>
            <span className="flex-1 min-w-0" style={{ textDecoration: x.fixedAt ? "line-through" : "none" }}>{x.text}</span>
            <span style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>{x.by} · {eqDay(localDay(x.at))}{x.fixedAt ? ` · fixed ${eqDay(localDay(x.fixedAt))}${x.fixedBy ? ` by ${x.fixedBy}` : ""}` : ""}</span>
            {x.fixedAt
              ? <Btn onClick={() => patch(x.id, { fixedAt: "", fixedBy: "" })}>Reopen</Btn>
              : <Btn kind="moss" onClick={() => patch(x.id, { fixedAt: new Date().toISOString(), fixedBy: me || "" })}><Check size={13} /> Fixed</Btn>}
          </div>
        ))}
      </div>

      <div className="rounded-sm overflow-hidden mb-4" style={panel}>
        {head(<CalendarDays size={15} />, "Service schedule", mode !== "rule" && <Btn onClick={() => setMode("rule")}><Plus size={13} /> Add</Btn>)}
        {mode === "rule" && (
          <div className="px-4 py-3 flex gap-2 flex-wrap items-center" style={{ borderBottom: `1px solid ${C.kraft}` }}>
            <input autoFocus style={{ ...inputStyle, flex: 1, minWidth: 160 }} value={rule.what} onChange={(e) => setRule({ ...rule, what: e.target.value })} placeholder="Oil change, grease, registration" />
            <span style={{ fontFamily: MONO, fontSize: 12 }}>every</span>
            <input type="number" style={{ ...inputStyle, width: 90 }} value={rule.every} onChange={(e) => setRule({ ...rule, every: e.target.value })} />
            <select style={{ ...inputStyle, width: "auto" }} value={rule.per} onChange={(e) => setRule({ ...rule, per: e.target.value })}>
              {unit.meterUnit === "mi" && <option value="mi">miles</option>}
              {unit.meterUnit === "hr" && <option value="hr">hours</option>}
              <option value="months">months</option>
            </select>
            <Btn kind="primary" disabled={!rule.what.trim() || !(Number(rule.every) > 0)} onClick={() => {
              add({ kind: "rule", unitId: unit.id, what: rule.what.trim(), every: Number(rule.every), per: rule.per, fromDate: localToday(), fromMeter: unit.meter === "" ? "" : unit.meter });
              setRule({ ...rule, what: "", every: "" }); setMode(null);
            }}>Save</Btn>
            <Btn onClick={() => setMode(null)}>Cancel</Btn>
          </div>
        )}
        {rules.length === 0 ? <div className="px-4 py-3 text-sm" style={{ color: C.faint }}>No schedule yet. Add things like oil every 5,000 miles or registration every 12 months.</div> : rules.map((r) => {
          const st = eqRuleStatus(r, unit, of(unit, "service"));
          return (
            <div key={r.id} className="px-4 py-2 flex items-center gap-3 flex-wrap text-sm" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <span className="flex-1 min-w-0"><b>{r.what}</b> <span style={{ color: C.faint }}>every {num(r.every)} {r.per === "months" ? "months" : EQ_METERS[r.per]}</span></span>
              <EqChip tone={st.state === "due" ? "bad" : st.state === "soon" ? "warn" : "ok"}>{st.label}</EqChip>
              <button title="Remove" onClick={() => window.confirm(`Stop tracking "${r.what}"?`) && remove(r.id)} style={{ color: C.faint }}><Trash2 size={14} /></button>
            </div>
          );
        })}
        {rules.length > 0 && <div className="px-4 py-1 text-xs" style={{ color: C.faint }}>When one is done, log it below and pick it under "Counts as scheduled" to restart the count.</div>}
      </div>

      <div className="rounded-sm overflow-hidden mb-8" style={panel}>
        {head(<Wrench size={15} />, "Service log", mode !== "service" && <Btn kind="primary" onClick={() => setMode("service")}><Plus size={13} /> Log service</Btn>)}
        {mode === "service" && <div className="px-4 pt-3"><EquipmentServiceForm unit={unit} rules={rules} me={me} onSave={(row) => saveService(row)} onCancel={() => setMode(null)} /></div>}
        {services.length === 0 ? <div className="px-4 py-3 text-sm" style={{ color: C.faint }}>No service logged yet.</div> : services.map((x) => (
          mode === x.id ? (
            <div key={x.id} className="px-4 pt-3" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <EquipmentServiceForm unit={unit} rules={rules} entry={x} me={me} onSave={(row) => saveService(row, x)} onCancel={() => setMode(null)} />
            </div>
          ) : (
            <div key={x.id} className="px-4 py-3" style={{ borderBottom: `1px solid ${C.kraft}` }}>
              <div className="flex items-baseline gap-3 flex-wrap">
                <span className="sm:order-0" style={{ fontFamily: MONO, fontSize: 12, color: C.faint, minWidth: 92 }}>{eqDay(x.date)}</span>
                {x.cost !== "" && x.cost != null && <span className="sm:order-2" style={{ fontFamily: MONO, fontWeight: 800 }}>{money(x.cost)}</span>}
                <span className="flex-1 sm:hidden" />
                <span className="basis-full sm:basis-0 sm:flex-1 min-w-0 sm:order-1" style={{ fontWeight: 700 }}>{x.what}</span>
                <button onClick={() => setMode(x.id)} className="flex items-center gap-1 text-xs px-2 py-0.5 rounded-sm sm:order-3" style={{ fontFamily: MONO, border: `1px solid ${C.kraftDark}` }}><Pencil size={12} /> Edit</button>
                <button title="Delete" className="sm:order-4" onClick={() => window.confirm(`Delete "${x.what}" from ${eqDay(x.date)}?`) && remove(x.id)} style={{ color: C.faint }}><Trash2 size={14} /></button>
              </div>
              <div className="text-xs mt-1" style={{ fontFamily: MONO, color: C.faint }}>
                {[x.doneBy && `by ${x.doneBy}`, unit.meterUnit && x.meter !== "" && x.meter != null && `at ${num(x.meter)} ${EQ_METERS[unit.meterUnit]}`, x.loggedBy && `logged by ${x.loggedBy}`].filter(Boolean).join(" · ")}
              </div>
              {x.note && <div className="text-sm mt-2" style={{ whiteSpace: "pre-wrap" }}>{x.note}</div>}
              {(x.photos || []).length > 0 && (
                <div className="flex flex-wrap gap-2 mt-2">
                  {x.photos.map((ph, i) => (
                    <button key={ph.id} onClick={() => setViewing({ photos: x.photos, i })} style={{ width: 64, height: 64 }}>
                      <img src={photoSrc(ph)} alt="Receipt" className="w-full h-full object-cover rounded-sm" style={{ border: `1px solid ${C.kraftDark}` }} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )
        ))}
      </div>
      <div className="mb-8">
        <button className="text-xs underline" style={{ color: C.faint, fontFamily: MONO }} onClick={() => { if (window.confirm(`Take ${unit.name} off the list? Its history is kept.`)) { patch(unit.id, { archived: true }); onBack(); } }}>
          Take {unit.name} off the list
        </button>
      </div>
      {viewing && <PhotoViewer photos={viewing.photos} index={viewing.i} onIndex={(i) => setViewing({ ...viewing, i })} onClose={() => setViewing(null)} />}
    </div>
  );
}

/* ---------------- Trucks & dumps ----------------
   What we owe Ero for his dump trailer ($20 a dump) and truck ($1 a mile),
   and Buck for dumping wood refuse at his place ($40 a dump) and renting
   his equipment ($150 an hour, timed with a start/stop timer). Anyone can log
   a dump; Paid takes it back off. Personal use of Ero's truck or trailer
   goes on its own tab ("Leo owes Ero") so it never mixes with what the
   business owes. Personal use of the Allison (the company truck) runs the
   other way: that person owes Good News, 33 cents a mile, on their own tab.

   One list holds everything: charges, payments, and a "rates" row. Each
   charge keeps the rate it was logged at, so changing a rate later doesn't
   rewrite old charges. */
const HAUL_DEFAULT_RATES = { eroDump: 20, buckDump: 40, mile: 1, buckRental: 150, allison: 0.33 };
// Hours to "1h 25m" for rental lines.
const haulHours = (h) => { const m = Math.round((Number(h) || 0) * 60); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`; };
const haulDay = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "");
const PAY_METHODS = ["Cash", "Check", "Venmo", "Zelle", "Other"];

// Which running total a row belongs to.
const haulAccount = (e) => (e.kind === "paid" ? e.account
  : e.payee === "Buck" ? "buck"
  : e.payee === "GNWS" ? `gnws:${e.by || "?"}` // personal miles in the Allison: they owe us
  : e.personal ? `personal:${e.by || "?"}` : "ero");
const haulAccountLabel = (a) => (a === "ero" ? "We owe Ero" : a === "buck" ? "We owe Buck"
  : a.startsWith("gnws:") ? `${a.slice(5)} owes Good News (Allison)`
  : `${a.slice(9)} owes Ero (personal)`);

function haulBalances(entries) {
  const bal = { ero: 0, buck: 0 };
  entries.forEach((e) => {
    if (e.kind === "rates") return;
    const a = haulAccount(e);
    bal[a] = (bal[a] || 0) + (e.kind === "paid" ? -1 : 1) * (Number(e.amount) || 0);
  });
  return bal;
}

function haulText(e) {
  if (e.kind === "paid") return `Paid ${e.account === "buck" ? "Buck" : (e.account || "").startsWith("gnws:") ? "Good News" : "Ero"}${e.method ? ` by ${/^(Venmo|Zelle)$/.test(e.method) ? e.method : e.method.toLowerCase()}` : ""}`;
  if (e.kind === "rental") return e.endedAt || !e.startedAt
    ? `${haulHours(e.qty)} equipment rental from Buck`
    : `Equipment rental from Buck, running since ${fmtClock(e.startedAt)}`;
  if (e.kind === "miles" && e.payee === "GNWS") return `${num(e.qty, Number.isInteger(Number(e.qty)) ? 0 : 1)} mi in the Allison`;
  if (e.kind === "miles") return `${num(e.qty, Number.isInteger(Number(e.qty)) ? 0 : 1)} mi in Ero's truck`;
  const n = Number(e.qty) || 1;
  return e.payee === "Buck" ? `${n > 1 ? `${n} dumps` : "Dump"} at Buck's` : `${n > 1 ? `${n} dumps` : "Dump"} with Ero's trailer`;
}

/* ---------------- Driving ----------------
   Paying people back for driving their own vehicle for work: miles at a
   per-mile rate, and driving hours they weren't clocked in for at an
   hourly rate. One list holds the trips, the payments, and a "rates" row.
   Each trip keeps the rates it was logged at, so changing a rate later
   doesn't rewrite old trips. What's owed shows by person, and on Payroll
   for the week. */
const DRIVE_DEFAULT_RATES = { mile: 0.7, hour: 20 };
const driveRates = (list) => ({ ...DRIVE_DEFAULT_RATES, ...((list || []).find((e) => e.id === "rates") || {}) });
const driveTrips = (list) => (list || []).filter((e) => e.kind === "trip");
const driveText = (e) => [
  Number(e.miles) > 0 ? `${num(e.miles, Number.isInteger(Number(e.miles)) ? 0 : 1)} mi` : "",
  Number(e.hours) > 0 ? haulHours(e.hours) : "",
].filter(Boolean).join(" + ");

function DrivingView({ entries, onChange, team, whoWorking, setWhoWorking, onAddTeamMember }) {
  const list = entries || [];
  const rates = driveRates(list);
  const [date, setDate] = useState(localDay(new Date()));
  const [miles, setMiles] = useState("");
  const [hours, setHours] = useState("");
  const [note, setNote] = useState("");
  const [flash, setFlash] = useState("");
  const [paying, setPaying] = useState(null); // person being paid
  const [pay, setPay] = useState({});
  const [editRates, setEditRates] = useState(null);
  const [who, setWho] = useState("all");

  const m = Number(miles) || 0, h = Number(hours) || 0;
  const amountNow = Math.round((m * rates.mile + h * rates.hour) * 100) / 100;
  const add = () => {
    if (!whoWorking || !(m > 0 || h > 0)) return;
    const e = {
      id: uid(), kind: "trip", person: whoWorking, date, miles: m, hours: h, note: note.trim(),
      mileRate: rates.mile, hourRate: rates.hour, amount: amountNow, at: new Date().toISOString(),
    };
    onChange([e, ...list]);
    setMiles(""); setHours(""); setNote("");
    setFlash(`${driveText(e)} logged for ${e.person}: ${money(e.amount)}`);
    setTimeout(() => setFlash(""), 3000);
  };

  // What each person is owed: their trips less what they've been paid.
  const owed = {};
  list.forEach((e) => {
    if (e.kind === "trip") owed[e.person] = (owed[e.person] || 0) + (Number(e.amount) || 0);
    if (e.kind === "paid") owed[e.person] = (owed[e.person] || 0) - (Number(e.amount) || 0);
  });
  const people = Object.keys(owed).sort();

  const startPay = (person) => {
    setPaying(person);
    setPay({ amount: Math.max(0, Math.round(owed[person] * 100) / 100) || "", method: "Cash", date: localDay(new Date()), note: "" });
  };
  const savePay = () => {
    const amt = Number(pay.amount);
    if (!(amt > 0)) return;
    onChange([{ id: uid(), kind: "paid", person: paying, amount: amt, method: pay.method, date: pay.date,
      note: (pay.note || "").trim(), by: whoWorking || "", at: new Date().toISOString() }, ...list]);
    setPaying(null);
  };
  const remove = (e) => {
    const what = e.kind === "paid" ? `payment of ${money(e.amount)} to ${e.person}` : `${driveText(e)} for ${e.person} (${money(e.amount)})`;
    if (!window.confirm(`Delete the ${what} from ${haulDay(e.date)}?`)) return;
    onChange(list.filter((x) => x.id !== e.id));
  };
  const saveRates = () => {
    const r = { id: "rates", kind: "rates" };
    Object.keys(DRIVE_DEFAULT_RATES).forEach((k) => { r[k] = Number(editRates[k]) || DRIVE_DEFAULT_RATES[k]; });
    onChange([r, ...list.filter((e) => e.id !== "rates")]);
    setEditRates(null);
  };

  const history = list
    .filter((e) => e.kind === "trip" || e.kind === "paid")
    .filter((e) => who === "all" || e.person === who)
    .slice()
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.at || "").localeCompare(a.at || ""));
  const card = { background: C.panel, border: `1px solid ${C.kraftDark}` };

  return (
    <div>
      <div className="rounded-sm p-4 mb-4" style={card}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>Log driving for work</div>
        <div className="text-xs mb-3" style={{ color: C.faint }}>
          Your own vehicle, for a work errand or delivery. We pay you back {money(rates.mile)} a mile, and {money(rates.hour)} an hour for driving you weren't clocked in for.
        </div>
        <Field label="Who drove" required>
          <WhoSelect team={team} current={whoWorking} onChange={setWhoWorking} onAddMember={onAddTeamMember} big />
        </Field>
        {!whoWorking ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Pick your name to log miles or hours.</div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 mt-3">
              <Field label="Date"><input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
              <Field label="Where and why">
                <input style={inputStyle} value={note} placeholder="Parts run to Grass Valley…" onChange={(e) => setNote(e.target.value)} />
              </Field>
              <Field label="Miles">
                <input type="number" min="0" inputMode="decimal" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={miles}
                  placeholder="0" onChange={(e) => setMiles(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
              </Field>
              <Field label="Hours driving, off the clock">
                <input type="number" min="0" step="0.25" inputMode="decimal" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={hours}
                  placeholder="0" onChange={(e) => setHours(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
              </Field>
            </div>
            <div className="text-xs mt-1" style={{ color: C.faint }}>Leave hours blank if you were clocked in while driving. That time is already paid.</div>
            <div className="mt-3">
              <Btn kind="primary" big onClick={add} disabled={!(m > 0 || h > 0)}>
                <Plus size={14} /> Log it{amountNow > 0 ? `: ${money(amountNow)}` : ""}
              </Btn>
            </div>
            {flash && <div className="mt-2 text-sm flex items-center gap-1" style={{ color: C.moss, fontWeight: 700 }}><Check size={14} /> {flash}</div>}
          </>
        )}
      </div>

      <div className="rounded-sm p-4 mb-4" style={card}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 8 }}>What we owe for driving</div>
        {people.length === 0 && <div className="text-sm text-center py-3" style={{ color: C.faint }}>Nothing logged yet.</div>}
        <div className="space-y-2">
          {people.map((p) => (
            <div key={p} className="px-3 py-2 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
              <div className="flex items-center justify-between gap-2">
                <span style={{ fontWeight: 700 }}>{p}</span>
                <span className="flex items-center gap-2">
                  <span style={{ fontFamily: MONO, fontWeight: 800, fontSize: 17, color: owed[p] > 0.004 ? C.redwood : C.moss }}>
                    {owed[p] < -0.004 ? `${money(-owed[p])} ahead` : money(owed[p])}
                  </span>
                  {paying !== p && <Btn onClick={() => startPay(p)}><Check size={13} /> Paid</Btn>}
                </span>
              </div>
              {paying === p && (
                <div className="mt-2 pt-2 grid grid-cols-2 sm:grid-cols-4 gap-2 items-end" style={{ borderTop: `1px solid ${C.kraft}` }}>
                  <Field label="Amount"><input type="number" style={{ ...inputStyle, fontFamily: MONO, textAlign: "right" }} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></Field>
                  <Field label="How">
                    <select style={inputStyle} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
                      {[...PAY_METHODS, "With paycheck"].map((x) => <option key={x}>{x}</option>)}
                    </select>
                  </Field>
                  <Field label="Date"><input type="date" style={inputStyle} value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} /></Field>
                  <Field label="Note"><input style={inputStyle} value={pay.note} placeholder="Check #, etc." onChange={(e) => setPay({ ...pay, note: e.target.value })} /></Field>
                  <div className="col-span-2 sm:col-span-4 flex gap-2 justify-end">
                    <Btn onClick={() => setPaying(null)}>Cancel</Btn>
                    <Btn kind="primary" onClick={savePay} disabled={!(Number(pay.amount) > 0)}>Save payment</Btn>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="mt-3 text-xs flex flex-wrap items-center gap-2" style={{ color: C.faint }}>
          {editRates ? (
            <>
              {[["mile", "$ per mile"], ["hour", "$ per hour"]].map(([k, label]) => (
                <label key={k} className="flex items-center gap-1">{label}
                  <input type="number" step="0.01" style={{ ...inputStyle, width: 80, padding: "3px 6px", fontFamily: MONO }} value={editRates[k]} onChange={(e) => setEditRates({ ...editRates, [k]: e.target.value })} />
                </label>
              ))}
              <Btn onClick={() => setEditRates(null)}>Cancel</Btn>
              <Btn kind="primary" onClick={saveRates}>Save rates</Btn>
              <span>New rates apply to new trips only.</span>
            </>
          ) : (
            <>
              <span style={{ fontFamily: MONO }}>Rates: {money(rates.mile)}/mi · {money(rates.hour)}/hr</span>
              <button className="underline" onClick={() => setEditRates({ ...rates })}>Change</button>
            </>
          )}
        </div>
      </div>

      <div className="rounded-sm p-4" style={card}>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div style={{ fontWeight: 800, fontSize: 15 }}>History</div>
          <select style={{ ...inputStyle, width: 150, padding: "4px 8px", fontSize: 13 }} value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="all">Everyone</option>
            {people.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        {history.length === 0 ? (
          <div className="text-sm text-center py-3" style={{ color: C.faint }}>Nothing yet.</div>
        ) : (
          <div className="space-y-1">
            {history.map((e) => (
              <div key={e.id} className="flex items-start justify-between gap-2 px-3 py-2 rounded-sm text-sm" style={{ background: C.paper }}>
                <div>
                  <div style={{ fontWeight: 700 }}>
                    {e.kind === "paid" ? `Paid ${e.person}${e.method ? ` (${e.method.toLowerCase()})` : ""}` : `${e.person}: ${driveText(e)}`}
                  </div>
                  <div style={{ fontFamily: MONO, fontSize: 11, color: C.faint }}>
                    {haulDay(e.date)}{e.note ? ` · ${e.note}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span style={{ fontFamily: MONO, fontWeight: 800, color: e.kind === "paid" ? C.moss : C.ink }}>
                    {e.kind === "paid" ? "−" : ""}{money(e.amount)}
                  </span>
                  <button onClick={() => remove(e)} title="Delete" className="opacity-60 hover:opacity-100"><Trash2 size={14} /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function TrucksDumpsView({ entries, onChange, team, whoWorking, setWhoWorking, onAddTeamMember }) {
  const list = entries || [];
  const rates = { ...HAUL_DEFAULT_RATES, ...(list.find((e) => e.id === "rates") || {}) };
  const [personal, setPersonal] = useState(false);
  const [date, setDate] = useState(localDay(new Date()));
  const [note, setNote] = useState("");
  const [miles, setMiles] = useState("");
  const [allisonMiles, setAllisonMiles] = useState("");
  const [flash, setFlash] = useState("");
  const [paying, setPaying] = useState(null); // account being paid
  const [pay, setPay] = useState({});
  const [filter, setFilter] = useState("all");
  const [editRates, setEditRates] = useState(null);
  const [rentHours, setRentHours] = useState("");

  /* Buck's equipment rental timer. The running rental is a row with a start
     time and no end, saved like everything else, so it keeps counting if
     the app closes and shows on every phone. */
  const running = list.find((e) => e.kind === "rental" && e.startedAt && !e.endedAt) || null;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running?.id]);
  const runningHours = running ? Math.max(0, (now - new Date(running.startedAt).getTime()) / 3600000) : 0;
  const startRental = () => {
    if (!whoWorking || running) return;
    onChange([{ id: uid(), kind: "rental", payee: "Buck", personal: false, qty: 0, rate: rates.buckRental, amount: 0,
      startedAt: new Date().toISOString(), date: localDay(new Date()), by: whoWorking, note: note.trim(), at: new Date().toISOString() }, ...list]);
    setNote("");
  };
  const stopRental = () => {
    if (!running) return;
    const end = new Date();
    // Charged on the exact time, so it matches what the timer showed.
    const exact = Math.max(0, (end - new Date(running.startedAt)) / 3600000);
    const amount = Math.round(exact * (Number(running.rate) || 0) * 100) / 100;
    onChange(list.map((e) => (e.id === running.id
      ? { ...e, endedAt: end.toISOString(), qty: Math.round(exact * 1000) / 1000, amount }
      : e)));
    setFlash(`Rental stopped: ${haulHours(exact)}, ${money(amount)}`);
    setTimeout(() => setFlash(""), 3500);
  };
  // For when nobody started the timer: type the hours in.
  const addRentalHours = () => {
    const h = Number(rentHours);
    if (!(h > 0)) return;
    log({ kind: "rental", payee: "Buck", qty: h, rate: rates.buckRental, personal: false });
    setRentHours("");
  };

  const bal = haulBalances(list);
  const accounts = Object.keys(bal).filter((a) => a === "ero" || a === "buck" || Math.abs(bal[a]) > 0.004 ||
    list.some((e) => haulAccount(e) === a));

  const log = (patch) => {
    if (!whoWorking) return;
    const e = { id: uid(), date, by: whoWorking, note: note.trim(), at: new Date().toISOString(), personal, ...patch };
    e.amount = Math.round((Number(e.qty) || 0) * (Number(e.rate) || 0) * 100) / 100;
    onChange([e, ...list]);
    setNote("");
    setFlash(`${haulText(e)}${e.personal ? " (personal)" : ""}: ${money(e.amount)} logged`);
    setTimeout(() => setFlash(""), 2500);
  };
  const addMiles = () => {
    const m = Number(miles);
    if (!(m > 0)) return;
    log({ kind: "miles", payee: "Ero", qty: m, rate: rates.mile });
    setMiles("");
  };
  // Personal trips in the company truck. Always personal, always owed to Good News.
  const addAllison = () => {
    const m = Number(allisonMiles);
    if (!(m > 0)) return;
    log({ kind: "miles", payee: "GNWS", qty: m, rate: rates.allison, personal: true });
    setAllisonMiles("");
  };

  const startPay = (a) => {
    setPaying(a);
    setPay({ amount: Math.max(0, Math.round(bal[a] * 100) / 100) || "", method: "Cash", date: localDay(new Date()), note: "" });
  };
  const savePay = () => {
    const amt = Number(pay.amount);
    if (!(amt > 0)) return;
    onChange([{ id: uid(), kind: "paid", account: paying, amount: amt, method: pay.method, date: pay.date,
      note: (pay.note || "").trim(), by: whoWorking || "", at: new Date().toISOString() }, ...list]);
    setPaying(null);
  };
  const remove = (e) => {
    if (!window.confirm(`Delete "${haulText(e)}" (${money(e.amount)}) from ${haulDay(e.date)}?`)) return;
    onChange(list.filter((x) => x.id !== e.id));
  };
  const saveRates = () => {
    const r = { id: "rates", kind: "rates" };
    Object.keys(HAUL_DEFAULT_RATES).forEach((k) => { r[k] = Number(editRates[k]) || HAUL_DEFAULT_RATES[k]; });
    onChange([r, ...list.filter((e) => e.id !== "rates")]);
    setEditRates(null);
  };

  const history = list
    .filter((e) => e.kind !== "rates")
    .filter((e) => filter === "all" || (filter === "personal" ? /^(personal|gnws):/.test(haulAccount(e)) : haulAccount(e) === filter))
    .slice()
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.at || "").localeCompare(a.at || ""));

  const bigBtn = (bg) => ({ background: bg, color: "#fff", fontFamily: MONO, fontWeight: 800, fontSize: 14, padding: "14px 10px", borderRadius: 2, letterSpacing: "0.03em" });
  const card = { background: C.panel, border: `1px solid ${C.kraftDark}` };

  return (
    <div>
      <div className="rounded-sm p-4 mb-4" style={card}>
        <Field label="Who's logging" required>
          <WhoSelect team={team} current={whoWorking} onChange={setWhoWorking} onAddMember={onAddTeamMember} big />
        </Field>
        {!whoWorking ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Pick your name to log a dump or miles.</div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 mt-3">
              <Field label="Date"><input type="date" style={inputStyle} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
              <Field label="Note (optional)"><input style={inputStyle} value={note} placeholder="Where, what load…" onChange={(e) => setNote(e.target.value)} /></Field>
            </div>
            <label className="flex items-center gap-2 mt-2 text-sm">
              <input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} />
              Personal use, not for work <span style={{ color: C.faint }}>({whoWorking} owes Ero)</span>
            </label>
            <div className={`grid gap-2 mt-3 ${personal ? "grid-cols-1" : "grid-cols-2"}`}>
              <button style={bigBtn(C.moss)} onClick={() => log({ kind: "dump", payee: "Ero", qty: 1, rate: rates.eroDump })}>
                Ero's trailer dump<div style={{ fontWeight: 400, fontSize: 12 }}>+{money(rates.eroDump)}</div>
              </button>
              {!personal && (
                <button style={bigBtn(C.gold)} onClick={() => log({ kind: "dump", payee: "Buck", qty: 1, rate: rates.buckDump, personal: false })}>
                  Dump at Buck's<div style={{ fontWeight: 400, fontSize: 12 }}>+{money(rates.buckDump)}</div>
                </button>
              )}
            </div>
            <div className="flex items-end gap-2 mt-2">
              <Field label={`Miles in Ero's truck (${money(rates.mile)} a mile)`}>
                <input type="number" min="0" inputMode="decimal" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={miles}
                  placeholder="0" onChange={(e) => setMiles(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addMiles(); }} />
              </Field>
              <Btn kind="primary" onClick={addMiles} disabled={!(Number(miles) > 0)}>
                <Plus size={14} /> Add{Number(miles) > 0 ? ` ${money(Number(miles) * rates.mile)}` : ""}
              </Btn>
            </div>
            {flash && <div className="mt-2 text-sm flex items-center gap-1" style={{ color: C.moss, fontWeight: 700 }}><Check size={14} /> {flash}</div>}
          </>
        )}
      </div>

      <div className="rounded-sm p-4 mb-4" style={card}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>Personal use of the Allison</div>
        <div className="text-xs mb-2" style={{ color: C.faint }}>
          Took the company truck for your own errand? Log the round-trip miles. {money(rates.allison)} a mile goes on your own tab and you pay Good News back. Uses the date and note above.
        </div>
        <div className="flex items-end gap-2">
          <Field label="Round-trip miles">
            <input type="number" min="0" inputMode="decimal" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={allisonMiles}
              placeholder="0" onChange={(e) => setAllisonMiles(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addAllison(); }} />
          </Field>
          <Btn kind="primary" onClick={addAllison} disabled={!whoWorking || !(Number(allisonMiles) > 0)}>
            <Plus size={14} /> Add{Number(allisonMiles) > 0 ? ` ${money(Number(allisonMiles) * rates.allison)}` : ""}
          </Btn>
        </div>
        {!whoWorking && <div className="text-xs mt-1" style={{ color: C.faint }}>Pick your name above first.</div>}
      </div>

      <div className="rounded-sm p-4 mb-4" style={card}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>Equipment rental from Buck</div>
        <div className="text-xs mb-2" style={{ color: C.faint }}>{money(rates.buckRental)} an hour. Put what you're renting in the note above before you start.</div>
        {running ? (
          <div className="text-center">
            <div style={{ fontFamily: MONO, fontSize: 12, letterSpacing: "0.08em", color: C.faint }}>RENTAL RUNNING</div>
            <div style={{ fontFamily: MONO, fontSize: 40, fontWeight: 800, lineHeight: 1.1, color: C.gold }}>{fmtDuration(runningHours * 3600)}</div>
            <div className="text-sm mb-3" style={{ color: C.faint }}>
              {money(runningHours * (Number(running.rate) || 0))} so far · started {fmtClock(running.startedAt)} by {running.by}{running.note ? ` · ${running.note}` : ""}
            </div>
            <button style={{ ...bigBtn(C.redwood), width: "100%", fontSize: 17 }} onClick={stopRental}>STOP RENTAL</button>
          </div>
        ) : (
          <>
            <button style={{ ...bigBtn(C.gold), width: "100%", fontSize: 16, opacity: whoWorking ? 1 : 0.5 }} disabled={!whoWorking} onClick={startRental}>
              START RENTAL TIMER
            </button>
            <div className="flex items-end gap-2 mt-2">
              <Field label="Or type the hours">
                <input type="number" min="0" step="0.25" inputMode="decimal" style={{ ...inputStyle, textAlign: "right", fontFamily: MONO }} value={rentHours}
                  placeholder="0" onChange={(e) => setRentHours(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addRentalHours(); }} />
              </Field>
              <Btn kind="primary" onClick={addRentalHours} disabled={!whoWorking || !(Number(rentHours) > 0)}>
                <Plus size={14} /> Add{Number(rentHours) > 0 ? ` ${money(Number(rentHours) * rates.buckRental)}` : ""}
              </Btn>
            </div>
            {!whoWorking && <div className="text-xs mt-1" style={{ color: C.faint }}>Pick your name above first.</div>}
          </>
        )}
      </div>

      <div className="rounded-sm p-4 mb-4" style={card}>
        <div style={{ fontWeight: 800, fontSize: 15, marginBottom: 8 }}>Running tabs</div>
        <div className="space-y-2">
          {accounts.map((a) => (
            <div key={a} className="px-3 py-2 rounded-sm" style={{ background: C.paper, border: `1px solid ${C.kraft}` }}>
              <div className="flex items-center justify-between gap-2">
                <span style={{ fontWeight: 700 }}>{haulAccountLabel(a)}</span>
                <span className="flex items-center gap-2">
                  <span style={{ fontFamily: MONO, fontWeight: 800, fontSize: 17, color: bal[a] > 0.004 ? C.redwood : C.moss }}>
                    {bal[a] < -0.004 ? `${money(-bal[a])} ahead` : money(bal[a])}
                  </span>
                  {paying !== a && <Btn onClick={() => startPay(a)}><Check size={13} /> Paid</Btn>}
                </span>
              </div>
              {paying === a && (
                <div className="mt-2 pt-2 grid grid-cols-2 sm:grid-cols-4 gap-2 items-end" style={{ borderTop: `1px solid ${C.kraft}` }}>
                  <Field label="Amount"><input type="number" style={{ ...inputStyle, fontFamily: MONO, textAlign: "right" }} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></Field>
                  <Field label="How">
                    <select style={inputStyle} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value })}>
                      {PAY_METHODS.map((m) => <option key={m}>{m}</option>)}
                    </select>
                  </Field>
                  <Field label="Date"><input type="date" style={inputStyle} value={pay.date} onChange={(e) => setPay({ ...pay, date: e.target.value })} /></Field>
                  <Field label="Note"><input style={inputStyle} value={pay.note} placeholder="Check #, etc." onChange={(e) => setPay({ ...pay, note: e.target.value })} /></Field>
                  <div className="col-span-2 sm:col-span-4 flex gap-2 justify-end">
                    <Btn onClick={() => setPaying(null)}>Cancel</Btn>
                    <Btn kind="primary" onClick={savePay} disabled={!(Number(pay.amount) > 0)}>Save payment</Btn>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="mt-3 text-xs flex flex-wrap items-center gap-2" style={{ color: C.faint }}>
          {editRates ? (
            <>
              {[["eroDump", "Ero dump $"], ["buckDump", "Buck dump $"], ["mile", "Ero $/mile"], ["buckRental", "Buck rental $/hr"], ["allison", "Allison personal $/mile"]].map(([k, label]) => (
                <label key={k} className="flex items-center gap-1">{label}
                  <input type="number" style={{ ...inputStyle, width: 70, padding: "3px 6px", fontFamily: MONO }} value={editRates[k]} onChange={(e) => setEditRates({ ...editRates, [k]: e.target.value })} />
                </label>
              ))}
              <Btn onClick={() => setEditRates(null)}>Cancel</Btn>
              <Btn kind="primary" onClick={saveRates}>Save rates</Btn>
              <span>New rates apply to new entries only.</span>
            </>
          ) : (
            <>
              <span style={{ fontFamily: MONO }}>Rates: Ero dump {money(rates.eroDump)} · Buck dump {money(rates.buckDump)} · Ero truck {money(rates.mile)}/mi · Buck rental {money(rates.buckRental)}/hr · Allison personal {money(rates.allison)}/mi</span>
              <button className="underline" onClick={() => setEditRates({ ...rates })}>Change</button>
            </>
          )}
        </div>
      </div>

      <div className="rounded-sm p-4" style={card}>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <div style={{ fontWeight: 800, fontSize: 15 }}>History</div>
          <div className="flex gap-1">
            {[["all", "All"], ["ero", "Ero"], ["buck", "Buck"], ["personal", "Personal"]].map(([id, label]) => (
              <button key={id} onClick={() => setFilter(id)} className="px-2.5 py-1 rounded-sm text-xs"
                style={{ fontFamily: MONO, background: filter === id ? C.ink : "transparent", color: filter === id ? "#fff" : C.faint, border: `1px solid ${filter === id ? C.ink : C.kraftDark}` }}>
                {label}
              </button>
            ))}
          </div>
        </div>
        {!history.length ? (
          <div className="text-sm text-center py-4" style={{ color: C.faint }}>Nothing logged yet.</div>
        ) : (
          <div className="space-y-1">
            {history.map((e) => (
              <div key={e.id} className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-sm text-sm" style={{ background: e.kind === "paid" ? "#eef2e8" : C.paper }}>
                <div className="min-w-0">
                  <div>
                    <span style={{ fontFamily: MONO, color: C.faint, marginRight: 8 }}>{haulDay(e.date)}</span>
                    <span style={{ fontWeight: e.kind === "paid" ? 700 : 500 }}>{haulText(e)}</span>
                    {e.kind !== "paid" && e.personal && <span className="ml-1 text-xs px-1 rounded-sm" style={{ background: C.kraft, color: C.faint }}>personal</span>}
                  </div>
                  <div className="text-xs truncate" style={{ color: C.faint }}>{[e.by, e.note].filter(Boolean).join(" · ")}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span style={{ fontFamily: MONO, fontWeight: 700, color: e.kind === "paid" ? C.moss : C.ink }}>
                    {e.kind === "rental" && e.startedAt && !e.endedAt ? "running" : `${e.kind === "paid" ? "−" : "+"}${money(e.amount)}`}
                  </span>
                  <button onClick={() => remove(e)} title="Delete this entry" className="opacity-40 hover:opacity-100"><Trash2 size={13} /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- Reports ----------------
   Ten shop-floor reports over one date range and one work-type filter.
   Everything is derived from records the crew already produce — the work
   log, the time clock, POs, received units, work orders — so nothing here
   needs extra data entry to stay true.

   Where a number can't be trusted (no timed batches yet, a ship date
   that's still only a plan) the report says so rather than printing a
   confident zero. */

const REPORTS = [
  { id: "throughput", label: "Throughput by step", stepFilter: true },
  { id: "yield", label: "Yield & recovery", stepFilter: false },
  { id: "waste", label: "Waste", stepFilter: true },
  { id: "people", label: "Person productivity", stepFilter: true },
  { id: "labor", label: "Clock hours vs logged", stepFilter: true },
  { id: "purchasing", label: "Purchasing summary", stepFilter: false },
  { id: "aging", label: "Yard aging", stepFilter: false },
  { id: "stock", label: "Stock & days of cover", stepFilter: false },
  { id: "ontime", label: "Work orders & on-time", stepFilter: false },
];

function ReportShell({ title, subtitle, children, empty }) {
  return (
    <div className="rounded-sm overflow-hidden" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
      <div className="px-4 py-3" style={{ borderBottom: `1px solid ${C.kraftDark}` }}>
        <div style={{ fontWeight: 800 }}>{title}</div>
        {subtitle && <div className="text-xs mt-0.5" style={{ color: C.faint }}>{subtitle}</div>}
      </div>
      {empty ? <div className="px-4 py-10 text-center text-sm" style={{ color: C.faint }}>{empty}</div> : children}
    </div>
  );
}

function RTable({ head, rows, foot }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full" style={{ borderCollapse: "collapse", fontSize: 13 }}>
        <thead>
          <tr style={{ background: C.kraft }}>
            {head.map((h, i) => (
              <th key={i} className={`px-3 py-2 ${i === 0 ? "text-left" : "text-right"}`}
                  style={{ fontFamily: MONO, fontSize: 11, color: C.faint, whiteSpace: "nowrap" }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} style={{ borderTop: `1px solid ${C.kraft}` }}>
              {r.map((cell, j) => (
                <td key={j} className={`px-3 py-2 ${j === 0 ? "text-left" : "text-right"}`}
                    style={{ fontFamily: j === 0 ? undefined : MONO, fontWeight: j === 0 ? 700 : 400, whiteSpace: "nowrap" }}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {foot && (
          <tfoot>
            <tr style={{ borderTop: `2px solid ${C.kraftDark}`, background: C.paper }}>
              {foot.map((cell, j) => (
                <td key={j} className={`px-3 py-2 ${j === 0 ? "text-left" : "text-right"}`}
                    style={{ fontFamily: MONO, fontWeight: 800, whiteSpace: "nowrap" }}>
                  {cell}
                </td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

function ReportsTab({ sortLog, shifts, products, units, purchaseOrders, suppliers, workOrders, team }) {
  const [report, setReport] = useState("throughput");
  const [from, setFrom] = useState(addDays(today(), -30));
  const [to, setTo] = useState(today());
  const [step, setStep] = useState("all");

  const def = REPORTS.find((r) => r.id === report);
  const inRange = (d) => !!d && d >= from && d <= to;
  const rangeLabel = `${from} → ${to}`;

  // Work-log rows for the current range and work type.
  const logRows = (sortLog || []).filter((e) => inRange(e.date) && (step === "all" || logStep(e) === step));
  const stepName = stepLabel;

  const copyTSV = (head, rows) => {
    const text = [head.join("\t"), ...rows.map((r) => r.map((c) => (typeof c === "object" ? "" : String(c))).join("\t"))].join("\n");
    navigator.clipboard?.writeText(text);
  };

  /* ---- 1. Throughput by step ---- */
  const Throughput = () => {
    const steps = step === "all" ? WORK_STEPS.map((p) => p.id) : [step];
    const rows = steps.map((id) => {
      const rs = logRows.filter((e) => logStep(e) === id && Number(e.seconds) > 0 && !e.timeOnly);
      const boards = rs.reduce((s, e) => s + logBoardsIn(e), 0);
      const secs = rs.reduce((s, e) => s + (Number(e.seconds) || 0), 0);
      const rate = secs > 0 ? boards / (secs / 3600) : 0;
      return { id, batches: rs.length, boards, hours: hoursDecimal(secs), rate, target: rate * TARGET_MULTIPLIER };
    }).filter((r) => r.batches > 0).sort((a, b) => b.boards - a.boards);

    const head = ["Step", "Batches", "Boards", "Hours", "Bd/hr", "Target"];
    const body = rows.map((r) => [stepName(r.id), num(r.batches), num(r.boards), r.hours.toFixed(2), num(r.rate, 0), num(r.target, 0)]);
    const tb = rows.reduce((s, r) => s + r.boards, 0), th = rows.reduce((s, r) => s + r.hours, 0);
    return (
      <ReportShell
        title="Throughput by process step" subtitle={`${rangeLabel} · only batches with a timer count`}
        empty={rows.length ? null : "No timed batches in this range."}
      >
        <RTable head={head} rows={body} foot={["All steps", num(rows.reduce((s, r) => s + r.batches, 0)), num(tb), th.toFixed(2), num(th > 0 ? tb / th : 0, 0), ""]} />
      </ReportShell>
    );
  };

  /* ---- 2. Yield & recovery (Sort only) ---- */
  const Yield = () => {
    const rs = (sortLog || []).filter((e) => inRange(e.date) && logStep(e) === "sorting" && Number(e.rawBoards) > 0);
    const bySize = {};
    rs.forEach((e) => {
      const p = resolveRawProduct(e, products);
      const key = p?.sku || e.rawSku || "Unknown";
      const b = (bySize[key] = bySize[key] || { raw: 0, n: 0, p: 0, mill: 0, waste: 0, batches: 0 });
      b.raw += Number(e.rawBoards) || 0;
      b.n += Number(e.toN) || 0;
      b.p += Number(e.toP) || 0;
      b.mill += Number(e.toMill) || 0;
      b.waste += Number(e.toWaste) || 0;
      b.batches += 1;
    });
    const rows = Object.entries(bySize).map(([sku, b]) => ({ sku, ...b, good: b.n + b.p }))
      .sort((a, b) => (a.raw ? a.good / a.raw : 0) - (b.raw ? b.good / b.raw : 0));
    const pct = (x, of) => (of > 0 ? `${((x / of) * 100).toFixed(1)}%` : "—");
    const head = ["Raw size", "Batches", "Boards in", "Sellable", "Mill", "Waste", "Recovery", "Waste %"];
    const body = rows.map((r) => [r.sku, num(r.batches), num(r.raw), num(r.good), num(r.mill), num(r.waste), pct(r.good, r.raw), pct(r.waste, r.raw)]);
    const t = rows.reduce((a, r) => ({ raw: a.raw + r.raw, good: a.good + r.good, mill: a.mill + r.mill, waste: a.waste + r.waste }), { raw: 0, good: 0, mill: 0, waste: 0 });
    return (
      <ReportShell
        title="Yield & recovery by raw size" subtitle={`${rangeLabel} · sorting only · worst recovery first`}
        empty={rows.length ? null : "No sort batches in this range."}
      >
        <RTable head={head} rows={body} foot={["All sizes", "", num(t.raw), num(t.good), num(t.mill), num(t.waste), pct(t.good, t.raw), pct(t.waste, t.raw)]} />
      </ReportShell>
    );
  };

  /* ---- 3. Waste ---- */
  const Waste = () => {
    const byStep = {}, byPerson = {};
    logRows.forEach((e) => {
      const w = logWaste(e); if (!w) return;
      byStep[logStep(e)] = (byStep[logStep(e)] || 0) + w;
      byPerson[e.by || "Unattributed"] = (byPerson[e.by || "Unattributed"] || 0) + w;
    });
    const boardsIn = logRows.reduce((s, e) => s + logBoardsIn(e), 0);
    const totalWaste = Object.values(byStep).reduce((s, v) => s + v, 0);
    const stepRows = Object.entries(byStep).sort((a, b) => b[1] - a[1]).map(([id, w]) => [stepName(id), num(w), boardsIn > 0 ? `${((w / boardsIn) * 100).toFixed(1)}%` : "—"]);
    const personRows = Object.entries(byPerson).sort((a, b) => b[1] - a[1]).map(([n, w]) => [n, num(w)]);
    return (
      <div className="space-y-3">
        <ReportShell title="Waste by step" subtitle={`${rangeLabel} · ${num(totalWaste)} boards wasted of ${num(boardsIn)} handled`}
          empty={stepRows.length ? null : "No waste recorded in this range."}>
          <RTable head={["Step", "Waste boards", "% of boards handled"]} rows={stepRows} />
        </ReportShell>
        {personRows.length > 0 && (
          <ReportShell title="Waste by person" subtitle="Same range and work type">
            <RTable head={["Person", "Waste boards"]} rows={personRows} />
          </ReportShell>
        )}
      </div>
    );
  };

  /* ---- 4. Person productivity ---- */
  const People = () => {
    const by = {};
    logRows.forEach((e) => {
      const k = e.by || "Unattributed";
      const b = (by[k] = by[k] || { boards: 0, seconds: 0, countedSec: 0, batches: 0, waste: 0 });
      b.boards += logBoardsIn(e); b.seconds += Number(e.seconds) || 0; b.batches += 1; b.waste += logWaste(e);
      // Hours include time-only logs; the board rate only uses counted ones.
      if (!e.timeOnly) b.countedSec += Number(e.seconds) || 0;
    });
    const rows = Object.entries(by).map(([name, b]) => ({ name, ...b, rate: b.countedSec > 0 ? b.boards / (b.countedSec / 3600) : 0 }))
      .sort((a, b) => b.rate - a.rate);
    const head = ["Person", "Batches", "Boards", "Hours", "Bd/hr", "Waste"];
    const body = rows.map((r) => [r.name, num(r.batches), num(r.boards), hoursDecimal(r.seconds).toFixed(2), r.countedSec > 0 ? num(r.rate, 0) : "—", num(r.waste)]);
    return (
      <ReportShell title="Person productivity" subtitle={`${rangeLabel}${step === "all" ? " · all work types" : ` · ${stepName(step)} only`}`}
        empty={rows.length ? null : "Nothing logged in this range."}>
        <RTable head={head} rows={body} />
      </ReportShell>
    );
  };

  /* ---- 5. Clock hours vs logged work ---- */
  const Labor = () => {
    const clocked = {};
    (shifts || []).filter((sh) => sh.clockIn && inRange(localDay(sh.clockIn))).forEach((sh) => {
      clocked[sh.person] = (clocked[sh.person] || 0) + shiftSeconds(sh);
    });
    const logged = {};
    logRows.forEach((e) => { logged[e.by || "Unattributed"] = (logged[e.by || "Unattributed"] || 0) + (Number(e.seconds) || 0); });
    const names = [...new Set([...Object.keys(clocked), ...Object.keys(logged)])].sort();
    const rows = names.map((n) => {
      const c = clocked[n] || 0, l = logged[n] || 0;
      return [n, hoursDecimal(c).toFixed(2), hoursDecimal(l).toFixed(2), hoursDecimal(Math.max(0, c - l)).toFixed(2), c > 0 ? `${((l / c) * 100).toFixed(0)}%` : "—"];
    });
    const tc = Object.values(clocked).reduce((s, v) => s + v, 0);
    const tl = Object.values(logged).reduce((s, v) => s + v, 0);
    return (
      <ReportShell
        title="Clock hours vs logged work" subtitle={`${rangeLabel} · the gap is paid time not attached to a batch`}
        empty={names.length ? null : "No clock or work records in this range. The time clock only started collecting recently."}
      >
        <RTable
          head={["Person", "Clocked", "Logged", "Unaccounted", "Captured"]} rows={rows}
          foot={["Everyone", hoursDecimal(tc).toFixed(2), hoursDecimal(tl).toFixed(2), hoursDecimal(Math.max(0, tc - tl)).toFixed(2), tc > 0 ? `${((tl / tc) * 100).toFixed(0)}%` : "—"]}
        />
      </ReportShell>
    );
  };

  /* ---- 7. Purchasing summary ---- */
  const Purchasing = () => {
    const pos = (purchaseOrders || []).filter((po) => inRange(po.date));
    const rows = pos.slice().sort((a, b) => (b.date || "").localeCompare(a.date || "")).map((po) => {
      const v = suppliers.find((s) => s.id === po.supplierId);
      const boards = (po.lines || []).reduce((s, l) => s + (Number(l.boardCount) || 0) * (Number(l.copies) || 1), 0);
      return [po.number || "—", v?.name || "Unknown", po.date || "—", num(boards), po.status === "ordered" ? "Ordered" : "Received", po.paymentStatus || "Unpaid"];
    });
    const boards = pos.reduce((s, po) => s + (po.lines || []).reduce((x, l) => x + (Number(l.boardCount) || 0) * (Number(l.copies) || 1), 0), 0);
    return (
      <ReportShell title="Purchasing summary" subtitle={`${rangeLabel} · ${num(boards)} boards received`}
        empty={rows.length ? null : "No purchase orders in this range."}>
        <RTable head={["PO", "Vendor", "Date", "Boards", "Status", "Payment"]} rows={rows}
          foot={["Total", "", "", num(boards), "", ""]} />
      </ReportShell>
    );
  };

  /* ---- 8. Yard aging ---- */
  const Aging = () => {
    const open = (units || []).filter((u) => Number(u.boardsRemaining) > 0);
    const days = (d) => (d ? Math.floor((new Date(`${today()}T12:00:00`) - new Date(`${d}T12:00:00`)) / 86400000) : null);
    const buckets = [
      { label: "0–30 days", min: 0, max: 30 },
      { label: "31–60 days", min: 31, max: 60 },
      { label: "61–90 days", min: 61, max: 90 },
      { label: "Over 90 days", min: 91, max: Infinity },
    ];
    const rows = buckets.map((b) => {
      const us = open.filter((u) => { const a = days(u.receivedDate); return a != null && a >= b.min && a <= b.max; });
      return [b.label, num(us.length), num(us.reduce((s, u) => s + (Number(u.boardsRemaining) || 0), 0))];
    });
    const oldest = open.slice().sort((a, b) => (a.receivedDate || "").localeCompare(b.receivedDate || "")).slice(0, 12).map((u) => {
      const po = purchaseOrders.find((p) => p.id === u.poId);
      const v = suppliers.find((s) => s.id === po?.supplierId);
      return [u.sizeLabel, po?.number || "—", v?.name || "—", u.receivedDate || "—", `${days(u.receivedDate) ?? "—"} d`, num(u.boardsRemaining)];
    });
    const unknownDate = open.filter((u) => !u.receivedDate).length;
    return (
      <div className="space-y-3">
        <ReportShell title="Yard aging — unsorted pallets" subtitle={`As of ${today()} · ${num(open.length)} pallets still holding boards${unknownDate ? ` · ${unknownDate} with no received date` : ""}`}
          empty={open.length ? null : "Nothing sitting in the yard."}>
          <RTable head={["Age", "Pallets", "Boards"]} rows={rows} />
        </ReportShell>
        {oldest.length > 0 && (
          <ReportShell title="Oldest pallets" subtitle="Clear these first">
            <RTable head={["Size", "PO", "Vendor", "Received", "Age", "Boards left"]} rows={oldest} />
          </ReportShell>
        )}
      </div>
    );
  };

  /* ---- 9. Stock & days of cover ---- */
  const Stock = () => {
    const daysInRange = Math.max(1, Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86400000) + 1);
    const consumed = {};
    (sortLog || []).filter((e) => inRange(e.date)).forEach((e) => {
      const id = e.inboundProductId || e.rawProductId;
      if (id) consumed[id] = (consumed[id] || 0) + logBoardsIn(e);
    });
    const rows = (products || [])
      .filter((p) => !p.archived && (p.category || "wood") === "wood")
      .map((p) => {
        const perDay = (consumed[p.id] || 0) / daysInRange;
        const onHand = Number(p.onHand) || 0;
        const cover = perDay > 0 ? onHand / perDay : null;
        const low = Number(p.reorderPoint) > 0 && onHand <= Number(p.reorderPoint);
        return { p, onHand, perDay, cover, low, sf: convertQty(p, onHand, canonicalUnitFor(p), "sf") };
      })
      .sort((a, b) => (a.cover == null ? Infinity : a.cover) - (b.cover == null ? Infinity : b.cover));
    const body = rows.map((r) => [
      `${r.low ? "⚠ " : ""}${r.p.sku}`,
      num(r.onHand),
      num(r.sf, 0),
      r.p.reorderPoint ? num(r.p.reorderPoint) : "—",
      r.perDay > 0 ? num(r.perDay, 1) : "—",
      r.cover == null ? "—" : `${num(r.cover, 0)} d`,
    ]);
    return (
      <ReportShell title="Stock position & days of cover"
        subtitle={`On hand now · burn rate from ${rangeLabel} (${daysInRange} days) · shortest cover first`}
        empty={rows.length ? null : "No wood SKUs to report."}>
        <RTable head={["SKU", "On hand", "≈ SF", "Reorder at", "Bd/day", "Cover"]} rows={body} />
      </ReportShell>
    );
  };

  /* ---- 10. Work orders & on-time ---- */
  const OnTime = () => {
    const wos = (workOrders || []).filter((w) => !w.archived);
    const byStatus = STATUS_FLOW.map((st) => [STATUS_LABEL[st], num(wos.filter((w) => (w.status || "not_started") === st).length)]);

    // Shipped inside the range. shippedAt is the real stamp; older orders
    // predate it and fall back to the planned ship date, which is flagged.
    const shipped = wos.filter((w) => w.status === "shipped").map((w) => ({
      w, actual: w.shippedAt ? localDay(w.shippedAt) : (w.shipDate || null), estimated: !w.shippedAt,
    })).filter((r) => inRange(r.actual));

    const withPromise = shipped.filter((r) => r.w.readyByDate);
    const lateness = (r) => Math.round((new Date(`${r.actual}T12:00:00`) - new Date(`${r.w.readyByDate}T12:00:00`)) / 86400000);
    const late = withPromise.filter((r) => lateness(r) > 0);
    const avgLate = late.length ? late.reduce((s, r) => s + lateness(r), 0) / late.length : 0;
    const estimatedCount = shipped.filter((r) => r.estimated).length;

    const openOverdue = wos.filter((w) => w.status !== "shipped" && w.readyByDate && w.readyByDate < today())
      .sort((a, b) => a.readyByDate.localeCompare(b.readyByDate))
      .map((w) => [w.number, w.customerName || "—", STATUS_LABEL[w.status] || w.status, w.readyByDate, `${Math.round((new Date(`${today()}T12:00:00`) - new Date(`${w.readyByDate}T12:00:00`)) / 86400000)} d`]);

    return (
      <div className="space-y-3">
        <ReportShell title="Work orders by stage" subtitle="Current pipeline, all open orders">
          <RTable head={["Stage", "Orders"]} rows={byStatus} />
        </ReportShell>
        <ReportShell
          title="On-time performance"
          subtitle={`Shipped ${rangeLabel}${estimatedCount ? ` · ${estimatedCount} shipped before ship-time was recorded, using their planned date` : ""}`}
          empty={shipped.length ? null : "Nothing shipped in this range."}
        >
          <RTable head={["Measure", "Value"]} rows={[
            ["Shipped in range", num(shipped.length)],
            ["Had a ready-by promise", num(withPromise.length)],
            ["Shipped late", num(late.length)],
            ["On-time rate", withPromise.length ? `${(((withPromise.length - late.length) / withPromise.length) * 100).toFixed(0)}%` : "—"],
            ["Average days late (when late)", late.length ? num(avgLate, 1) : "—"],
          ]} />
        </ReportShell>
        {openOverdue.length > 0 && (
          <ReportShell title="Open and past ready-by" subtitle="Still not shipped">
            <RTable head={["WO", "Customer", "Stage", "Ready by", "Overdue"]} rows={openOverdue} />
          </ReportShell>
        )}
      </div>
    );
  };

  const body = {
    throughput: Throughput, yield: Yield, waste: Waste, people: People, labor: Labor,
    purchasing: Purchasing, aging: Aging, stock: Stock, ontime: OnTime,
  }[report];
  const Body = body || Throughput;

  const preset = (days) => { setFrom(addDays(today(), -days)); setTo(today()); };

  return (
    <div className="max-w-4xl">
      <div className="rounded-sm p-4 mb-4" style={{ background: C.panel, border: `1px solid ${C.kraftDark}` }}>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="From" w={150}><input type="date" style={inputStyle} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To" w={150}><input type="date" style={inputStyle} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Btn onClick={() => { setFrom(weekStart(today())); setTo(today()); }}>This week</Btn>
          <Btn onClick={() => preset(30)}>Last 30 days</Btn>
          <Btn onClick={() => preset(365)}>Last year</Btn>
        </div>

        <div className="mt-3 pt-3" style={{ borderTop: `1px solid ${C.kraft}` }}>
          <div className="text-xs mb-1.5" style={{ fontFamily: MONO, color: C.faint }}>
            TYPE OF WORK {!def?.stepFilter && <span style={{ color: C.kraftDark }}>· not used by this report</span>}
          </div>
          <div className="flex flex-wrap gap-1.5" style={{ opacity: def?.stepFilter ? 1 : 0.4 }}>
            {[["all", "All work"], ...WORK_STEPS.map((p) => [p.id, p.label])].map(([id, label]) => (
              <button
                key={id} onClick={() => setStep(id)} disabled={!def?.stepFilter}
                className="px-2.5 py-1 rounded-sm text-xs"
                style={{ fontFamily: MONO, background: step === id ? C.ink : "transparent", color: step === id ? "#fff" : C.faint, border: `1px solid ${step === id ? C.ink : C.kraftDark}` }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5 mb-4">
        {REPORTS.map((r) => (
          <button
            key={r.id} onClick={() => setReport(r.id)}
            className="px-3 py-1.5 rounded-sm text-xs"
            style={{ fontFamily: MONO, background: report === r.id ? C.redwood : "transparent", color: report === r.id ? "#fff" : C.faint, border: `1px solid ${report === r.id ? C.redwood : C.kraftDark}` }}
          >
            {r.label}
          </button>
        ))}
      </div>

      <Body />
    </div>
  );
}

// Both screens changed the same record: keep each side's changes field by
// field instead of letting one whole copy win. Before this, a second
// person tapping Start on a work order threw away the first person's
// running clock, because their phone's copy of the order didn't have it
// yet (Ero, Dec 9). Lists of things with ids inside a record (clocks,
// lines, shipments) are merged the same way, item by item.
function mergeRow(baseRow, ourRow, theirRow) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const idList = (v) => Array.isArray(v) && v.every((x) => x && typeof x === "object" && x.id != null);
  const out = {};
  const keys = new Set([...Object.keys(theirRow || {}), ...Object.keys(ourRow || {})]);
  for (const k of keys) {
    const b = baseRow?.[k], o = ourRow?.[k], t = theirRow?.[k];
    let v;
    if (same(o, b)) v = t;                 // only they touched it (or nobody)
    else if (same(t, b)) v = o;            // only we touched it
    else if (idList(o) && idList(t) && (b == null || idList(b))) v = mergeCollections(b || [], o, t);
    else v = o;                            // both changed the same field: ours, as before
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function mergeCollections(baseline, ours, theirs) {
  if (!Array.isArray(ours) || !Array.isArray(theirs)) return ours;
  const keyed = (arr) => {
    const m = new Map();
    for (const r of arr) { if (r && r.id != null) m.set(r.id, r); }
    return m;
  };
  // Anything without a stable id can't be reconciled; fall back to ours.
  if (ours.some((r) => !r || r.id == null) || theirs.some((r) => !r || r.id == null)) return ours;

  const base = keyed(Array.isArray(baseline) ? baseline : []);
  const mine = keyed(ours);
  const yours = keyed(theirs);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  const result = [];
  const taken = new Set();
  // Walk their order first so records we never saw keep their position.
  for (const r of theirs) {
    if (base.has(r.id) && !mine.has(r.id)) continue;        // we deleted it
    const ourRow = mine.get(r.id);
    if (!ourRow) { result.push(r); taken.add(r.id); continue; }
    const baseRow = base.get(r.id);
    const weChanged = !baseRow || !same(baseRow, ourRow);
    result.push(!weChanged ? r : !baseRow ? ourRow : mergeRow(baseRow, ourRow, r));
    taken.add(r.id);
  }
  // Then anything we added that they've never seen. A row we already had
  // and didn't touch, that's gone from theirs, was deleted elsewhere: keep
  // it deleted rather than bringing it back from a stale screen.
  for (const r of ours) {
    if (taken.has(r.id) || yours.has(r.id)) continue;
    const baseRow = base.get(r.id);
    if (baseRow && same(baseRow, r)) continue;
    result.push(r);
  }
  return result;
}

/* Sync status + manual controls. Lives in the header so it's on every
   page: a dot for save state, "Save" to push pending edits immediately,
   and "Sync" to pull the latest. Turns into a prompt when another
   session has moved ahead and this tab has unsaved work. */
function SyncBar({ state, remoteAhead, lastSyncedAt, onSave, onSync, compact, saveError }) {
  const failed = state === "error";
  const label = failed ? "NOT SAVED" : state === "saving" ? "Saving…" : state === "synced" ? "Saved"
    : remoteAhead ? "Out of date" : "Up to date";
  const dot = failed ? C.redwood : state === "saving" ? C.gold : remoteAhead ? C.warn : C.moss;
  const ago = lastSyncedAt ? Math.round((Date.now() - lastSyncedAt) / 1000) : null;
  return (
    <div className="flex items-center gap-2">
      {!compact && (
        <span
          className="flex items-center gap-1.5"
          style={{ fontFamily: MONO, fontSize: 11, fontWeight: failed ? 700 : 400,
                   color: failed ? "#fff" : remoteAhead ? C.warn : "rgba(255,255,255,0.65)",
                   background: failed ? C.redwood : "transparent",
                   padding: failed ? "2px 6px" : 0, borderRadius: 3 }}
          title={failed ? `Save failed: ${saveError || "unknown error"}` : ago != null ? `Last synced ${ago}s ago` : ""}
        >
          <span style={{ width: 7, height: 7, borderRadius: 99, background: dot, display: "inline-block" }} />
          {/* On a phone the dot carries the state and the words are what
              push this row off the screen, so they wait for a wider one. */}
          <span className="hidden sm:inline">{label}</span>
        </span>
      )}
      <button
        onClick={onSave} title="Save now"
        className="flex items-center gap-1 px-2 py-1 rounded-sm hover:opacity-80"
        style={{ fontFamily: MONO, fontSize: 11, color: "#fff", border: "1px solid #4a423a" }}
      >
        <Check size={12} /> Save
      </button>
      <button
        onClick={onSync} title="Pull the latest data from the other devices"
        className="flex items-center gap-1 px-2 py-1 rounded-sm hover:opacity-80"
        style={{
          fontFamily: MONO, fontSize: 11,
          color: remoteAhead ? "#fff" : "#fff",
          background: remoteAhead ? C.warn : "transparent",
          border: `1px solid ${remoteAhead ? C.warn : "#4a423a"}`,
        }}
      >
        <RefreshCw size={12} /> Sync
      </button>
    </div>
  );
}

/* ---------------- Shipped celebration ----------------
   Pushing a job through to Shipped drops a cascade of balloons, logs,
   axes and whatever else over the screen for a few seconds. It never
   blocks a tap (pointer-events off) and skips itself for anyone whose
   phone is set to reduce motion. */
const CASCADE_MAIN = ["🎈", "🎈", "🎈", "🪵", "🪵", "🪵", "🪓", "🪓"];
const CASCADE_EXTRA = ["🎉", "🌲", "🚚", "📦", "⭐", "🔥", "🌈", "🦫", "🍕", "🎸", "🌻", "🐿️", "💥", "🥳", "🌵", "🛻", "🍾", "🦉", "🍄", "🎺", "🌮", "🦄", "💰", "🏆", "🍩", "🐻"];
const celebrateShipped = () => window.dispatchEvent(new Event("gnws-shipped"));

function ShipCascade() {
  const [drops, setDrops] = useState([]);
  useEffect(() => {
    const go = () => {
      try { if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return; } catch { /* old browser: go ahead */ }
      const batch = Array.from({ length: 70 }, () => {
        const pool = Math.random() < 0.6 ? CASCADE_MAIN : CASCADE_EXTRA;
        return {
          id: uid(),
          e: pool[Math.floor(Math.random() * pool.length)],
          left: Math.random() * 100,
          size: 22 + Math.random() * 30,
          delay: Math.random() * 1.2,
          dur: 2.2 + Math.random() * 1.8,
          spin: (Math.random() < 0.5 ? -1 : 1) * (90 + Math.random() * 360),
          sway: (Math.random() - 0.5) * 120,
        };
      });
      setDrops((d) => [...d, ...batch]);
      setTimeout(() => setDrops((d) => d.filter((x) => !batch.includes(x))), 4500);
    };
    window.addEventListener("gnws-shipped", go);
    return () => window.removeEventListener("gnws-shipped", go);
  }, []);
  if (!drops.length) return null;
  return createPortal(
    <div className="fixed inset-0 overflow-hidden" style={{ pointerEvents: "none", zIndex: 9999 }}>
      <style>{`@keyframes gnwsFall { from { transform: translate(0, -12vh) rotate(0deg); opacity: 1; } 85% { opacity: 1; } to { transform: translate(var(--sway), 110vh) rotate(var(--spin)); opacity: 0.2; } }`}</style>
      {drops.map((d) => (
        <span
          key={d.id}
          style={{
            position: "absolute", top: 0, left: `${d.left}vw`, fontSize: d.size, lineHeight: 1,
            "--spin": `${d.spin}deg`, "--sway": `${d.sway}px`,
            animation: `gnwsFall ${d.dur}s cubic-bezier(.35,.1,.6,1) ${d.delay}s both`,
          }}
        >{d.e}</span>
      ))}
    </div>,
    document.body,
  );
}

export default function App() {
  const { appUser, signOut, openTeamAccess } = useAuth();
  const [loaded, setLoaded] = useState(false);
  // Which tab you're on survives a reload — phones reclaim a backgrounded
  // tab often enough that "closed it for a bit, came back" was silently
  // dumping people back at the dashboard mid-batch. Draft data (the timer,
  // what's typed into the log form) already survived that in localStorage;
  // this makes the screen itself come back too, not just the data behind it.
  const [tab, _setTab] = useState(() => {
    try { return localStorage.getItem("gnws-nav-tab") || "dashboard"; } catch { return "dashboard"; }
  });
  const setTab = (next) => {
    _setTab(next);
    try { localStorage.setItem("gnws-nav-tab", next); } catch { /* private browsing or full quota */ }
  };
  const [customers, _setCustomers] = useState(SEED_CUSTOMERS);
  const [products, _setProducts] = useState(SEED_PRODUCTS);
  const [workOrders, _setWorkOrders] = useState([]);
  const [sortLog, _setSortLog] = useState([]);
  const [team, _setTeam] = useState(SEED_TEAM);
  const [suppliers, _setSuppliers] = useState(SEED_VENDORS);
  const [purchaseOrders, _setPurchaseOrders] = useState([]);
  const [units, _setUnits] = useState([]);
  const [shifts, _setShifts] = useState([]);
  const [schedule, _setSchedule] = useState([]);
  const [tasks, _setTasks] = useState([]);
  const [runs, _setRuns] = useState([]);
  const [haul, _setHaul] = useState([]);
  const [equipment, _setEquipment] = useState([]);
  const [sops, _setSops] = useState([]);
  const [drives, _setDrives] = useState([]);
  const [invLog, _setInvLog] = useState([]);
  const [goals, setGoals] = useState({ boardsPerHour: 100 });
  // Office's records, loaded only so work order edits can carry up to them.
  // Kept out of undo: undoing a work order edit here doesn't reach into Office.
  const [quotes, setQuotes] = useState([]);
  const [salesOrders, setSalesOrders] = useState([]);

  // --- Undo/redo history --------------------------------------------
  // Every meaningful action touches one or more of the 8 arrays above.
  // We snapshot all of them together before each change so undo always
  // restores a fully consistent state, never just one array out of sync
  // with the others. Two things keep this usable rather than annoying:
  //  1. Rapid-fire changes (typing into a field) are debounced into a
  //     single checkpoint instead of one step per keystroke.
  //  2. Actions that touch multiple arrays at once (e.g. logging a sort
  //     batch adjusts products, units, AND the sort log) are wrapped in
  //     runGrouped() so they undo together as one step, not three.
  const HISTORY_LIMIT = 60;
  const HISTORY_DEBOUNCE_MS = 800;
  const historyRef = useRef([]);
  const futureRef = useRef([]);
  const skipHistoryRef = useRef(false);
  const lastPushRef = useRef(0);
  const latestRef = useRef(null);
  const [historyCounts, setHistoryCounts] = useState({ undo: 0, redo: 0 });

  useEffect(() => {
    latestRef.current = { customers, products, workOrders, sortLog, team, suppliers, purchaseOrders, units, shifts, invLog, schedule, tasks, runs, haul, equipment, sops, drives };
  });

  const refreshHistoryCounts = () => setHistoryCounts({ undo: historyRef.current.length, redo: futureRef.current.length });

  const pushHistory = () => {
    if (skipHistoryRef.current || !latestRef.current || !loaded) return;
    const now = Date.now();
    if (now - lastPushRef.current < HISTORY_DEBOUNCE_MS) return;
    lastPushRef.current = now;
    historyRef.current.push(latestRef.current);
    if (historyRef.current.length > HISTORY_LIMIT) historyRef.current.shift();
    futureRef.current = [];
    refreshHistoryCounts();
  };

  const runGrouped = (fn) => {
    pushHistory();
    skipHistoryRef.current = true;
    try { fn(); } finally { skipHistoryRef.current = false; }
  };

  const applySnapshot = (snap, via) => {
    skipHistoryRef.current = true;
    _setCustomers(snap.customers);
    _setProducts(snap.products);
    // An undo changes orders too, and says so in their history.
    logWorkOrderChanges(workOrdersRef.current, snap.workOrders, via);
    workOrdersRef.current = snap.workOrders;
    _setWorkOrders(snap.workOrders);
    _setSortLog(snap.sortLog);
    _setTeam(snap.team);
    _setSuppliers(snap.suppliers);
    _setPurchaseOrders(snap.purchaseOrders);
    _setUnits(snap.units);
    _setShifts(snap.shifts || []);
    _setInvLog(snap.invLog || []);
    _setSchedule(snap.schedule || []);
    _setTasks(snap.tasks || []);
    _setRuns(snap.runs || []);
    _setHaul(snap.haul || []);
    _setEquipment(snap.equipment || []);
    _setSops(snap.sops || []);
    _setDrives(snap.drives || []);
    skipHistoryRef.current = false;
  };

  const undo = () => {
    if (historyRef.current.length === 0) return;
    const prev = historyRef.current.pop();
    futureRef.current.push(latestRef.current);
    if (futureRef.current.length > HISTORY_LIMIT) futureRef.current.shift();
    lastPushRef.current = 0; // next edit after an undo always gets its own checkpoint
    applySnapshot(prev, "undo");
    refreshHistoryCounts();
  };
  const redo = () => {
    if (futureRef.current.length === 0) return;
    const next = futureRef.current.pop();
    historyRef.current.push(latestRef.current);
    if (historyRef.current.length > HISTORY_LIMIT) historyRef.current.shift();
    lastPushRef.current = 0;
    applySnapshot(next, "redo");
    refreshHistoryCounts();
  };

  useEffect(() => {
    const onKeyDown = (e) => {
      const meta = e.metaKey || e.ctrlKey;
      if (!meta || e.key.toLowerCase() !== "z") return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const setCustomers = (v) => { pushHistory(); _setCustomers(v); };
  const setProducts = (v) => { pushHistory(); _setProducts(v); };

  /* Writes products AND records what moved. Every path that changes stock
     goes through this so an item's history is complete — a count, a sort
     batch, a receipt and a hand edit all leave the same kind of trail.
     Only real on-hand changes are recorded; renaming a SKU doesn't. */
  const setProductsLogged = (rawNext, { reason = "edit", note = "", by = "", sessionId = "" } = {}) => {
    const before = new Map((latestRef.current?.products || products).map((p) => [p.id, p]));
    // A SKU can't hold less than nothing. When sorting runs a count into the
    // ground the work log is the true record and the count was the error, so
    // the stock floors at zero and the shortfall is remembered on the item
    // rather than silently swallowed — the dashboards surface it in red.
    const next = clampProducts(rawNext, before);
    const adjustments = [];
    next.forEach((p) => {
      const prev = before.get(p.id);
      if (!prev) return;
      // Rework and waste move for their own reasons and are worth their own
      // history rows — otherwise "where did 300 boards go" has no answer.
      CONDITIONS.forEach((c) => {
        const from = Number(prev[c.key]) || 0;
        const to = Number(p[c.key]) || 0;
        if (from === to) return;
        adjustments.push(makeAdjustment({
          productId: p.id, from, to, reason, by, sessionId,
          note: [c.key === "onHand" ? "" : c.label, note].filter(Boolean).join(" · "),
        }));
      });
    });
    if (adjustments.length) {
      runGrouped(() => {
        _setProducts(next);
        _setInvLog([...adjustments, ...(latestRef.current?.invLog || invLog)]);
      });
    } else {
      setProducts(next);
    }
  };
  // Every change to an order is compared with what it was a moment ago
  // and written to that order's history (see diffWorkOrders).
  const setWorkOrders = (v) => {
    pushHistory();
    const next = typeof v === "function" ? v(workOrdersRef.current) : v;
    logWorkOrderChanges(workOrdersRef.current, next);
    workOrdersRef.current = next;
    _setWorkOrders(next);
  };
  const setSortLog = (v) => { pushHistory(); _setSortLog(v); };
  const setTeam = (v) => { pushHistory(); _setTeam(v); };
  const setSuppliers = (v) => { pushHistory(); _setSuppliers(v); };
  const setPurchaseOrders = (v) => { pushHistory(); _setPurchaseOrders(v); };
  const setUnits = (v) => { pushHistory(); _setUnits(v); };
  const setShifts = (v) => { pushHistory(); _setShifts(v); };
  const setInvLog = (v) => { pushHistory(); _setInvLog(v); };
  const setSchedule = (v) => { pushHistory(); _setSchedule(v); };
  const setTasks = (v) => { pushHistory(); _setTasks(v); };
  const setRuns = (v) => { pushHistory(); _setRuns(v); };
  const setHaul = (v) => { pushHistory(); _setHaul(v); };
  const setEquipment = (v) => { pushHistory(); _setEquipment(v); };
  const setSops = (v) => { pushHistory(); _setSops(v); };
  const setDrives = (v) => { pushHistory(); _setDrives(v); };

  // Work order history (see describeWOChanges). Its own collection, and
  // deliberately not part of undo snapshots: undoing a change is itself
  // something that happened, and gets its own line.
  const [woHistory, _setWoHistory] = useState([]);
  // Reorder card asks. Kept out of undo like history: an ask is something
  // someone did on the shop floor, not an edit to take back.
  const [reorders, setReorders] = useState([]);
  // The item whose reorder card was just scanned (?reorder=<id>).
  const [reorderScanId, setReorderScanId] = useState(null);
  const woHistoryRef = useRef(woHistory);
  woHistoryRef.current = woHistory;
  const [deviceUser, _setDeviceUser] = useState(readDeviceUser);
  const setDeviceUser = (name) => { writeDeviceUser(name); _setDeviceUser(name); };
  const deviceUserRef = useRef(deviceUser);
  deviceUserRef.current = deviceUser;
  // The list as of the last change, so two changes before the screen
  // redraws still each compare against the right "before".
  const workOrdersRef = useRef(workOrders);
  workOrdersRef.current = workOrders;
  const addWOHistory = (entries) => {
    if (!entries.length) return;
    const next = foldHistory(woHistoryRef.current, entries);
    woHistoryRef.current = next;
    _setWoHistory(next);
  };
  const logWorkOrderChanges = (prev, next, via) =>
    addWOHistory(diffWorkOrders(prev, next, { customers, products, statusLabel: STATUS_LABEL }, deviceUserRef.current, via));
  // Things that happen to an order without changing it: printing, starting work.
  const logWOEvent = (woId, label) => {
    const wo = workOrdersRef.current.find((w) => w.id === woId);
    if (wo) addWOHistory([makeHistoryEntry(wo, { field: "event", label }, deviceUserRef.current)]);
  };

  // Customer updates waiting to be sent (see pendingCustomerUpdates).
  const allCustomerUpdates = useMemo(() => pendingCustomerUpdates(workOrders, woHistory, STATUS_LABEL), [workOrders, woHistory]);
  // Still to send: the badge and the dashboard. Sent or skipped ones
  // only show on their own work order, where they can be resent.
  const customerUpdates = useMemo(() => allCustomerUpdates.filter((u) => !u.handled), [allCustomerUpdates]);
  const handleCustomerUpdate = (u, how, brandKey) => {
    const as = `(as ${BRANDS[brandKey]?.label || BRANDS.ethica.label})`;
    const label = how !== "sent" ? `Skipped the customer update: ${updWhat(u)}`
      : u.handled?.how === "sent" ? `Resent the email to the customer: ${updWhat(u)} ${as}`
      : `Opened an email to the customer: ${updWhat(u)} ${as}`;
    addWOHistory([{ ...makeHistoryEntry(u.wo, { field: "customerUpdate", label }, deviceUserRef.current), update: u.kind, how }]);
  };

  const [whoWorking, setWhoWorking] = useState("");
  const [activeWOId, setActiveWOId] = useState(null);
  const [activeProductId, setActiveProductId] = useState(null);
  const [jumpToUnitId, setJumpToUnitId] = useState(null);
  // The board count form, open over whatever tab you're on: after Stop on
  // an order's or a run's work clock, or straight from a scanned unit label.
  const [logJob, setLogJob] = useState(null);
  // Jobs still to come in a linear run started from a work order — sort,
  // then chop, then rip, all picked at once. The current job isn't in
  // here; it's whatever's already seeded into the active step's draft.
  const [workQueue, setWorkQueue] = useState([]);
  const [importOpen, setImportOpen] = useState(false);
  const [exitHint, setExitHint] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const saveTimers = useRef({});
  // Baseline per key: what this tab last saw in storage. Used to tell our
  // own edits apart from another tab's when merging at save time.
  const baselineRef = useRef({});

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const u = params.get("unit");
      if (u) { setJumpToUnitId(u); setLogJob({ step: "sorting", nonce: Math.random() }); }
      // A scanned reorder card. Taken off the address right away so a
      // refresh or a saved home-screen link doesn't ask again.
      const r = params.get("reorder");
      if (r) {
        setReorderScanId(r);
        params.delete("reorder");
        const rest = params.toString();
        window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}${window.location.hash}`);
      }
    } catch (e) { /* no-op if URL access is unavailable */ }
  }, []);

  // Seeds the exact same localStorage draft the Work tab's log form reads
  // on mount (see useDraft) — crew, work order, and starting guesses at
  // what's coming in and what it turns into. The form itself doesn't know
  // or care this came from a work order rather than someone filling it in
  // by hand; it's the same draft either way.
  const seedDraftFor = ({ step, crew, workOrderId, seedInboundId, seedOutboundId, seconds }) => {
    try {
      const draftKey = step === "sorting" ? "gnws-draft-sorting" : `gnws-draft-${step}`;
      const existing = JSON.parse(localStorage.getItem(draftKey) || "null") || {};
      const patch = { ...existing, workOrderId: workOrderId || "", crew };
      // The time comes from the work clock that was just stopped.
      if (seconds !== undefined) patch[step === "ship" ? "timer" : "clock"] = { running: false, elapsed: Math.max(0, Math.round(Number(seconds) || 0)), startedAt: null };
      if (step === "sorting") {
        if (seedInboundId) patch.rawProductId = seedInboundId;
      } else {
        if (seedInboundId) patch.inboundProductId = seedInboundId;
        if (seedOutboundId) patch.outboundProductId = seedOutboundId;
      }
      localStorage.setItem(draftKey, JSON.stringify(patch));
    } catch (e) { /* private browsing or a full quota — the flow still works, just unseeded */ }
  };

  // Stop on a work clock hands over one job per step that was being
  // worked. Seed and open the first; the rest wait their turn.
  const startWork = (jobs) => {
    if (!jobs.length) return;
    const [first, ...rest] = jobs;
    seedDraftFor(first);
    setWhoWorking(first.crew?.[0] || "");
    setLogJob({ ...first, fromClock: true, nonce: Math.random() });
    setWorkQueue(rest);
  };

  // Fired by the count form right after a batch is saved: on to the next
  // step that was on the clock, or close when that was the last one.
  const advanceQueue = () => {
    if (!workQueue.length) { setLogJob(null); return; }
    const [next, ...rest] = workQueue;
    seedDraftFor(next);
    setLogJob({ ...next, fromClock: true, nonce: Math.random() });
    setWorkQueue(rest);
  };
  const closeLog = () => { setLogJob(null); setWorkQueue([]); setJumpToUnitId(null); };

  // Stopped too soon: the jobs go back on their order's (or run's) clock,
  // paused with the time they had, and nothing is logged. Resume picks
  // it up from there.
  const backToClock = () => {
    if (!logJob?.fromClock) return;
    const jobs = [logJob, ...workQueue];
    const clock = {
      id: uid(), runningSince: "", crew: logJob.crew || [],
      wallSec: jobs.reduce((a, j) => a + (Number(j.seconds) || 0), 0),
      jobs: jobs.map((j) => ({ step: j.step, lineId: j.lineId || "", seedInboundId: j.seedInboundId || "", seedOutboundId: j.seedOutboundId || "" })),
    };
    const add = (t) => ({ ...t, clocks: [...(Array.isArray(t.clocks) ? t.clocks : []), clock] });
    if (logJob.runId) setRuns(runs.map((r) => (r.id === logJob.runId ? add(r) : r)));
    else if (logJob.workOrderId) {
      setWorkOrders(workOrders.map((w) => (w.id === logJob.workOrderId ? add(w) : w)));
      logWOEvent(logJob.workOrderId, `Put ${sessionJobsLabel(clock)} back on the clock, paused at ${fmtDuration(clock.wallSec)}`);
    }
    closeLog();
  };

  // Time without a board count: it counts toward the order's hours, the
  // step and the crew, and leaves inventory alone.
  const logTimeOnly = (seconds) => {
    if (!logJob) return;
    const wo = workOrders.find((w) => w.id === logJob.workOrderId);
    const crew = logJob.crew || [];
    const entry = {
      id: uid(), date: today(), by: crew.join(" + "), crew, step: logJob.step,
      batchLabel: `${stepLabel(logJob.step)}, time only`, timeOnly: true,
      workOrderId: logJob.workOrderId || "", workOrderNumber: wo?.number || "",
      seconds: Math.max(0, Math.round(Number(seconds) || 0)),
      startedAt: new Date().toISOString(),
      ...(logJob.runId ? { runId: logJob.runId, runNumber: logJob.runNumber || "" } : {}),
    };
    setSortLog([entry, ...sortLog]);
    advanceQueue();
  };

  /* ---- Storage sync ------------------------------------------------
     Collections are pulled and pushed through one table, so a tab that
     has been sitting open all day shows whatever it loaded that morning.
     Saving merges (see mergeCollections) so nothing is lost, but the
     screen can still be out of date, which is its own hazard on a shop
     floor. So this tab watches for changes from other sessions and says
     so, and you can pull or push on demand from the header. ---------- */

  // One list drives loading, syncing and saving, so a collection can't be
  // wired into one and forgotten in another.
  const COLLECTIONS = [
    { key: KEY.customers, set: _setCustomers, get: () => customers, arr: true },
    { key: KEY.products, set: _setProducts, get: () => products, arr: true },
    { key: KEY.workOrders, set: _setWorkOrders, get: () => workOrders, arr: true },
    { key: KEY.sortLog, set: _setSortLog, get: () => sortLog, arr: true },
    { key: KEY.team, set: _setTeam, get: () => team, arr: true },
    { key: KEY.suppliers, set: _setSuppliers, get: () => suppliers, arr: true },
    { key: KEY.purchaseOrders, set: _setPurchaseOrders, get: () => purchaseOrders, arr: true },
    { key: KEY.units, set: _setUnits, get: () => units, arr: true },
    { key: KEY.timeLog, set: _setShifts, get: () => shifts, arr: true },
    { key: KEY.invLog, set: _setInvLog, get: () => invLog, arr: true },
    { key: KEY.woHistory, set: _setWoHistory, get: () => woHistory, arr: true },
    { key: KEY.schedule, set: _setSchedule, get: () => schedule, arr: true },
    { key: KEY.tasks, set: _setTasks, get: () => tasks, arr: true },
    { key: KEY.runs, set: _setRuns, get: () => runs, arr: true },
    { key: KEY.haul, set: _setHaul, get: () => haul, arr: true },
    { key: KEY.equipment, set: _setEquipment, get: () => equipment, arr: true },
    { key: KEY.sops, set: _setSops, get: () => sops, arr: true },
    { key: KEY.drives, set: _setDrives, get: () => drives, arr: true },
    { key: KEY.reorders, set: setReorders, get: () => reorders, arr: true },
    { key: KEY.quotes, set: setQuotes, get: () => quotes, arr: true },
    { key: KEY.salesOrders, set: setSalesOrders, get: () => salesOrders, arr: true },
    { key: KEY.goals, set: (d) => setGoals(d && !Array.isArray(d) ? d : { boardsPerHour: 100 }), get: () => goals, arr: false },
  ];
  const collectionsRef = useRef(COLLECTIONS);
  collectionsRef.current = COLLECTIONS;

  const [syncState, setSyncState] = useState("idle"); // idle | saving | synced
  const [remoteAhead, setRemoteAhead] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);
  const pendingRef = useRef({});
  const loadedRef = useRef(false);

  // What storage held for each row the last time we read or wrote it, and
  // when it was saved. While the time hasn't moved, storage still holds
  // exactly that copy, so there's no need to download it again.
  const storedRef = useRef({});
  // A row that isn't there yet comes back null. Anything else going wrong
  // (no signal, Supabase refusing us) throws when `strict`, so the first
  // load can tell "empty" from "couldn't ask".
  const readKey = async (key, { strict = false } = {}) => {
    try {
      const res = await window.storage.get(key, true);
      const parsed = res && res.value ? JSON.parse(res.value) : null;
      if (parsed != null && res.updatedAt) storedRef.current[key] = { at: res.updatedAt, value: parsed };
      return parsed;
    } catch (e) {
      if (strict && !/not found/i.test(e?.message || "")) throw e;
      return null;
    }
  };
  // The rows whose saved time differs from the copy we hold. If the check
  // itself fails, assume all of them did, the old safe behavior.
  const changedKeys = async (keys) => {
    try {
      const stamps = await window.storage.stamps(keys);
      return keys.filter((k) => !storedRef.current[k] || stamps[k] !== storedRef.current[k].at);
    } catch (e) { return keys; }
  };
  // Storage's current copy of one row, downloading it only if it changed.
  const readKeyFresh = async (key) => {
    const [changed] = await changedKeys([key]);
    if (!changed && storedRef.current[key]) return storedRef.current[key].value;
    return readKey(key);
  };

  // One storage conversation per key at a time. A sync's read landing in
  // the middle of a save for the same key can come back with the copy from
  // just before the save, and putting that on screen quietly undoes the
  // edit that was being saved.
  const keyLocksRef = useRef({});
  const withKeyLock = (key, fn) => {
    const run = (keyLocksRef.current[key] || Promise.resolve()).then(fn);
    keyLocksRef.current[key] = run.catch(() => {});
    return run;
  };

  // Values that came straight from storage, so the save effect knows not
  // to queue them right back up as if someone had edited them. Used once
  // and cleared: an undo can later put the very same value back on screen,
  // and that one does need saving.
  const fromStorageRef = useRef({});

  // Put a newer copy from storage on screen without losing anything typed,
  // dragged or clicked while it was on its way. If nothing local is queued
  // for this key, storage's copy simply wins. If something is, it gets
  // merged on top of storage's copy and stays queued, now based on that
  // copy, so the eventual save merges against the right starting point
  // (see the note on writeKey).
  const applyFromStorage = (key, theirs) => {
    const c = collectionsRef.current.find((x) => x.key === key);
    if (!c) return;
    if (c.arr && !Array.isArray(theirs)) return;
    const entry = pendingRef.current[key];
    const seen = c.get();
    let next = theirs;
    if (entry) {
      // Goals is one object, not a list; the local edit is the newer one.
      next = c.arr ? mergeCollections(entry.base, entry.value, theirs) : entry.value;
      if (next !== entry.value) pendingRef.current[key] = { value: next, base: theirs };
    }
    baselineRef.current[key] = theirs;
    if (next === seen) return;
    if (!entry) fromStorageRef.current[key] = theirs;
    // A change can still be on its way to the screen when this runs (set,
    // but not drawn yet). If what's there isn't what we looked at, fold
    // that change in too rather than painting over it; it gets saved
    // like any other edit, against storage's copy.
    c.set((prev) => (prev === seen ? next : c.arr ? mergeCollections(seen, prev, next) : prev));
  };

  // Pull everything down, replacing what's on screen. Safe to call any
  // time: pending edits are flushed first, and anything edited while the
  // pull is still coming in is merged in rather than overwritten.
  const syncNow = async ({ silent = false } = {}) => {
    if (!silent) setSyncState("saving");
    await flushSaves();
    // All at once rather than one after another, so the stretch where the
    // screen is being refreshed is a single round trip, not eleven.
    // Only the rows someone else has saved since we last looked.
    const changed = new Set(await changedKeys(collectionsRef.current.map((c) => c.key)));
    await Promise.all(collectionsRef.current.filter((c) => changed.has(c.key)).map((c) => withKeyLock(c.key, async () => {
      const d = await readKey(c.key);
      if (d != null) applyFromStorage(c.key, d);
    })));
    setRemoteAhead(false);
    setLastSyncedAt(Date.now());
    if (!silent) { setSyncState("synced"); setTimeout(() => setSyncState("idle"), 1200); }
  };

  // After a work order save, Shopify orders that just got tracking (or
  // were just marked shipped) are fulfilled on the store. The save itself
  // never waits on Shopify.
  const shopifySyncingRef = useRef(new Set());
  const pushShopifyFulfill = async (wo) => {
    if (!wo?.id || shopifySyncingRef.current.has(wo.id)) return;
    shopifySyncingRef.current.add(wo.id);
    try {
      const d = await gnwsApi("/api/shopify-fulfill", { workOrderId: wo.id, workOrder: wo });
      if (d.shopifySync) {
        setWorkOrders((cur) => cur.map((w) => (w.id === wo.id ? { ...w, shopifySync: d.shopifySync, ...(d.shopifyOrderId ? { shopifyOrderId: d.shopifyOrderId } : {}) } : w)));
      }
    } catch (e) {
      setWorkOrders((cur) => cur.map((w) => (w.id === wo.id ? {
        ...w,
        shopifySync: { status: "error", tracking: shopifyTrackingKey(wo), at: new Date().toISOString(), message: e.message || "Couldn't reach Shopify." },
      } : w)));
    } finally {
      shopifySyncingRef.current.delete(wo.id);
    }
  };
  const queueShopifyFulfill = (before, after) => {
    const prev = new Map((Array.isArray(before) ? before : []).map((w) => [w.id, w]));
    for (const wo of after || []) {
      if (!isShopifyWorkOrder(wo) || wo.cancelledAt) continue;
      const key = shopifyTrackingKey(wo);
      if (!key) continue;
      if (wo.shopifySync?.status === "synced" && wo.shopifySync.tracking === key) continue;
      const old = prev.get(wo.id);
      const trackingChanged = key !== shopifyTrackingKey(old || {});
      const justShipped = wo.status === "shipped" && (old?.status !== "shipped");
      if (trackingChanged || justShipped) pushShopifyFulfill(wo);
    }
  };

  // `base` is the version the value being written was derived from. It must
  // be passed in rather than read at write time: a save queued before a
  // sync would otherwise merge against the *post*-sync baseline, and every
  // row the sync pulled in would look like something we had deleted — and
  // get dropped. That silently ate five SKUs before it was caught.
  const writeKey = (key, entry) => withKeyLock(key, async () => {
    const { value, base } = entry;
    let toWrite = value;
    if (Array.isArray(value)) {
      const remote = await readKeyFresh(key);
      if (Array.isArray(remote)) {
        const merged = mergeCollections(base, value, remote);
        if (JSON.stringify(merged) !== JSON.stringify(value)) {
          console.info("[merge] %s: reconciled with a change from another session", key);
        }
        toWrite = merged;
      }
    }
    const saved = await window.storage.set(key, JSON.stringify(toWrite), true);
    if (saved?.updatedAt) storedRef.current[key] = { at: saved.updatedAt, value: toWrite };
    // Only clear if nothing newer queued while this write was in
    // flight — otherwise a keystroke mid-await gets silently dropped
    // instead of waiting for its own turn.
    if (pendingRef.current[key] === entry) delete pendingRef.current[key];
    if (toWrite === value) {
      baselineRef.current[key] = toWrite;
    } else if (JSON.stringify(toWrite) !== JSON.stringify(value)) {
      // The merge pulled in another session's rows. Get them on screen
      // now: if the screen kept the unmerged list while the baseline
      // held the merged one, those rows would look like something we'd
      // deleted, and the next save would delete them for real.
      applyFromStorage(key, toWrite);
    } else {
      baselineRef.current[key] = toWrite;
    }
    if (key === KEY.workOrders && Array.isArray(toWrite)) queueShopifyFulfill(base, toWrite);
    return toWrite;
  });

  // Write anything still waiting on its debounce, right now.
  const flushSaves = async () => {
    const keys = Object.keys(pendingRef.current);
    if (!keys.length) return;
    setSyncState("saving");
    for (const key of keys) {
      if (saveTimers.current[key]) { clearTimeout(saveTimers.current[key]); delete saveTimers.current[key]; }
      const entry = pendingRef.current[key];
      if (!entry) continue; // already flushed by something else mid-loop
      try {
        // writeKey only clears it if nothing newer was queued meanwhile.
        await writeKey(key, entry);
      } catch (e) {
        // Leave it pending so the next save or flush retries it, and say so
        // out loud — a silent failure here is how a day's work disappears.
        console.error("Save failed for", key, e);
        setSaveError(e?.message || String(e));
        setSyncState("error");
        return;
      }
    }
    setSaveError(null);
    setSyncState("synced");
    setTimeout(() => setSyncState((v) => (v === "synced" ? "idle" : v)), 1200);
  };

  // First load. If storage can't be reached, keep trying and never mark the
  // app loaded: a loaded app saves what's on screen, and what's on screen
  // before a load is the built-in starter list. On Oct 27, phones that had
  // opened during the Supabase outage merged that starter list into the
  // real customers and products the moment the outage ended.
  const [loadError, setLoadError] = useState(null);
  useEffect(() => {
    let stop = false;
    const attempt = async () => {
      try {
        const got = [];
        for (const c of collectionsRef.current) got.push([c, await readKey(c.key, { strict: true })]);
        if (stop) return;
        for (const [c, d] of got) {
          if (d == null) continue;
          baselineRef.current[c.key] = d;
          if (c.arr) { if (Array.isArray(d) && d.length) c.set(d); }
          else c.set(d);
        }
        setLoadError(null);
        setLastSyncedAt(Date.now());
        loadedRef.current = true;
        setLoaded(true);
      } catch (e) {
        if (stop) return;
        setLoadError(e?.message || String(e));
        setTimeout(attempt, 15000);
      }
    };
    attempt();
    return () => { stop = true; };
  }, []);

  const saveKey = (key, value) => {
    // Just pulled from storage (a sync, or a save that merged in another
    // session's rows): storage already has it, and queuing it would only
    // hand the next edit a stale copy to fight with.
    const fromStorage = fromStorageRef.current[key];
    delete fromStorageRef.current[key];
    if (value === fromStorage) return;
    // Capture the baseline now, while it still matches the value.
    const entry = { value, base: pendingRef.current[key]?.base ?? baselineRef.current[key] };
    pendingRef.current[key] = entry;
    if (saveTimers.current[key]) clearTimeout(saveTimers.current[key]);
    saveTimers.current[key] = setTimeout(async () => {
      delete saveTimers.current[key];
      // A concurrent flushSaves (tab hidden, another save mid-flight) may
      // have already written and cleared this — nothing left to do.
      if (!pendingRef.current[key]) return;
      setSyncState("saving");
      try {
        await writeKey(key, entry);
      } catch (e) {
        console.error("Save failed for", key, e);
        setSaveError(e?.message || String(e));
        setSyncState("error");
        return;
      }
      setSaveError(null);
      setSyncState("synced");
      setTimeout(() => setSyncState((x) => (x === "synced" ? "idle" : x)), 1200);
    }, 500);
  };

  // Poll for other sessions' writes. If nothing local is pending we just
  // pull them in; if the user has unsaved edits we flag it and let them
  // choose, rather than yanking the screen out from under them.
  useEffect(() => {
    if (!loaded) return;
    const id = setInterval(async () => {
      if (document.hidden) return;
      const busy = Object.keys(pendingRef.current).length > 0;
      // One tiny request for the save times. Our own saves update the
      // times we hold, so anything that moved is someone else's save.
      const ahead = (await changedKeys(collectionsRef.current.map((c) => c.key))).length > 0;
      if (!ahead) { setRemoteAhead(false); return; }
      if (busy) setRemoteAhead(true);
      else await syncNow({ silent: true });
    }, 20000);
    return () => clearInterval(id);
  }, [loaded]);

  // Don't lose the last few hundred milliseconds of typing on a refresh.
  // Leaving: push anything still on its debounce so a refresh or an app
  // switch can't drop the last half-second of typing.
  // Coming back: pull straight away rather than waiting out the poll —
  // picking a phone back up after an hour is exactly when the screen is
  // most likely to be stale.
  useEffect(() => {
    const onHide = () => { if (Object.keys(pendingRef.current).length) flushSaves(); };
    const onVisibility = () => {
      if (document.hidden) onHide();
      else if (loadedRef.current) syncNow({ silent: true });
    };
    window.addEventListener("beforeunload", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => { if (loaded) saveKey(KEY.customers, customers); }, [customers, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.products, products); }, [products, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.workOrders, workOrders); }, [workOrders, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.sortLog, sortLog); }, [sortLog, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.team, team); }, [team, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.suppliers, suppliers); }, [suppliers, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.purchaseOrders, purchaseOrders); }, [purchaseOrders, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.units, units); }, [units, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.timeLog, shifts); }, [shifts, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.invLog, invLog); }, [invLog, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.woHistory, woHistory); }, [woHistory, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.schedule, schedule); }, [schedule, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.tasks, tasks); }, [tasks, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.runs, runs); }, [runs, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.haul, haul); }, [haul, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.equipment, equipment); }, [equipment, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.sops, sops); }, [sops, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.drives, drives); }, [drives, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.reorders, reorders); }, [reorders, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.quotes, quotes); }, [quotes, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.salesOrders, salesOrders); }, [salesOrders, loaded]);
  useEffect(() => { if (loaded) saveKey(KEY.goals, goals); }, [goals, loaded]);

  const addTeamMember = (name) => { if (!team.includes(name)) setTeam([...team, name]); };
  const removeTeamMember = (name) => {
    setTeam(team.filter((t) => t !== name));
    if (whoWorking === name) setWhoWorking("");
  };

  // Editing or deleting a sort-log entry has to undo its original inventory
  // effect (raw boards consumed, sorted outputs added) before applying the
  // new one — otherwise counts drift every time someone fixes a typo.
  // original and updated can each independently be sort-shaped or
  // process-shaped now that the edit dialog can reassign an entry's task
  // — e.g. correcting a batch logged as Rip to actually have been Chop.
  // Reverse whichever shape the original was in, then apply whichever
  // shape the update is in; same math as before when they match, correct
  // when they don't.
  const isProcessShapedEntry = (e) => !!(e.inboundProductId || e.outboundProductId);
  const updateSortEntry = (original, updated) => {
    runGrouped(() => {
      setProducts((prev) => {
        const origRaw = isProcessShapedEntry(original) ? null : resolveRawProduct(original, prev);
        const newRaw = isProcessShapedEntry(updated) ? null : resolveRawProduct(updated, prev);
        return prev.map((p) => {
          let onHand = Number(p.onHand) || 0;
          if (isProcessShapedEntry(original)) {
            if (p.id === original.inboundProductId) onHand += Number(original.inboundBoards) || 0;
            if (p.id === original.outboundProductId) onHand -= Number(original.outboundBoards) || 0;
          } else {
            // Matching by groupId/role means this still works even if
            // SKUs got renamed since the entry was logged.
            const origN = original.toNProductId, origP = original.toPProductId;
            if (origRaw) {
              if (p.id === origRaw.id) onHand += Number(original.rawBoards) || 0;
              if (origN ? p.id === origN : (p.groupId === origRaw.groupId && p.role === "sortedN")) onHand -= Number(original.toN) || 0;
              if (origP ? p.id === origP : (p.groupId === origRaw.groupId && p.role === "sortedP")) onHand -= Number(original.toP) || 0;
            }
            if (p.role === "millStock") onHand -= Number(original.toMill) || 0;
          }
          if (isProcessShapedEntry(updated)) {
            if (p.id === updated.inboundProductId) onHand -= Number(updated.inboundBoards) || 0;
            if (p.id === updated.outboundProductId) onHand += Number(updated.outboundBoards) || 0;
          } else {
            const updN = updated.toNProductId, updP = updated.toPProductId;
            if (newRaw) {
              if (p.id === newRaw.id) onHand -= Number(updated.rawBoards) || 0;
              if (updN ? p.id === updN : (p.groupId === newRaw.groupId && p.role === "sortedN")) onHand += Number(updated.toN) || 0;
              if (updP ? p.id === updP : (p.groupId === newRaw.groupId && p.role === "sortedP")) onHand += Number(updated.toP) || 0;
            }
            if (p.role === "millStock") onHand += Number(updated.toMill) || 0;
          }
          return onHand === (Number(p.onHand) || 0) ? p : { ...p, onHand };
        });
      });
      setUnits((prev) => prev.map((u) => {
        let remaining = Number(u.boardsRemaining) || 0;
        if (u.id === original.unitId) remaining += Number(original.rawBoards) || 0;
        if (u.id === updated.unitId) remaining -= Number(updated.rawBoards) || 0;
        return remaining === (Number(u.boardsRemaining) || 0) ? u : { ...u, boardsRemaining: Math.max(0, remaining) };
      }));
      setSortLog((prev) => prev.map((s) => (s.id === original.id ? { ...updated, id: original.id } : s)));
    });
  };

  const deleteSortEntry = (entry) => {
    // The work log line leaves the order's history with the entry, so
    // the deletion itself is what stays on record.
    if (entry.workOrderId) logWOEvent(entry.workOrderId, `Deleted a work log: ${workLogText(entry)}`);
    runGrouped(() => {
      // A ship load is a tally across many SKUs at once, so it puts back
      // each line's own stock quantity. This has to come first: ship
      // entries carry no inbound/outbound product id, and would otherwise
      // fall through to the Sort path and be reversed as if they were a
      // raw-size split.
      if (entry.tallies?.length) {
        const back = {};
        entry.tallies.forEach((t) => { back[t.productId] = (back[t.productId] || 0) + (Number(t.stockQty) || 0); });
        setProducts((prev) => prev.map((p) => (back[p.id] ? { ...p, onHand: (Number(p.onHand) || 0) + back[p.id] } : p)));
        setSortLog((prev) => prev.filter((s) => s.id !== entry.id));
        return;
      }
      // Generalized process-log entries (ProcessLogTab) reference exact
      // product ids directly — no groupId indirection needed, unlike the
      // Sort-specific path below which resolves by raw-size family.
      if (entry.inboundProductId || entry.outboundProductId) {
        setProducts((prev) => prev.map((p) => {
          if (p.id === entry.inboundProductId) return { ...p, onHand: (Number(p.onHand) || 0) + (Number(entry.inboundBoards) || 0) };
          if (p.id === entry.outboundProductId) return { ...p, onHand: (Number(p.onHand) || 0) - (Number(entry.outboundBoards) || 0) };
          return p;
        }));
        setSortLog((prev) => prev.filter((s) => s.id !== entry.id));
        return;
      }
      setProducts((prev) => {
        const raw = resolveRawProduct(entry, prev);
        // Newer Sort entries record exactly which SKUs the boards went to.
        // Older ones don't, so fall back to resolving by size family.
        const nId = entry.toNProductId || prev.find((p) => raw && p.groupId === raw.groupId && p.role === "sortedN")?.id;
        const pId = entry.toPProductId || prev.find((p) => raw && p.groupId === raw.groupId && p.role === "sortedP")?.id;
        return prev.map((p) => {
          let onHand = Number(p.onHand) || 0;
          if (raw && p.id === raw.id) onHand += Number(entry.rawBoards) || 0;
          if (nId && p.id === nId) onHand -= Number(entry.toN) || 0;
          if (pId && p.id === pId) onHand -= Number(entry.toP) || 0;
          if (p.role === "millStock") onHand -= Number(entry.toMill) || 0;
          return onHand === (Number(p.onHand) || 0) ? p : { ...p, onHand };
        });
      });
      setUnits((prev) => prev.map((u) => (u.id === entry.unitId ? { ...u, boardsRemaining: Math.max(0, (Number(u.boardsRemaining) || 0) + (Number(entry.rawBoards) || 0)) } : u)));
      setSortLog((prev) => prev.filter((s) => s.id !== entry.id));
    });
  };

  const newWorkOrder = () => {
    const w = {
      id: uid(), number: nextNumber(workOrders, "WO"),
      customerId: "", customerName: "", status: "not_started", brand: DEFAULT_BRAND, date: today(),
      createdAt: new Date().toISOString(),
      lines: [], readyByDate: "", shipDate: "", shipVia: "", notes: "",
    };
    setWorkOrders([w, ...workOrders]);
    setActiveWOId(w.id);
    goTab("orders");
    setOrdersSubTab("workorders");
  };

  // Beta: a work order to make stock. No customer; what it makes goes on
  // the lines, and a sales order can be named in its notes if it's for one.
  const newMakeWorkOrder = () => {
    const w = {
      id: uid(), number: nextNumber(workOrders, "WO"), kind: "make",
      customerId: "", customerName: "For stock", title: "Make for stock", status: "not_started", brand: DEFAULT_BRAND, date: today(),
      createdAt: new Date().toISOString(), createdBy: deviceUser || "",
      lines: [], readyByDate: "", shipDate: "", shipVia: "", notes: "",
    };
    setWorkOrders([w, ...workOrders]);
    setActiveWOId(w.id);
    goTab("work");
    setWorkSubTab("make");
  };

  const updateWO = (w) => {
    const cust = customers.find((c) => c.id === w.customerId);
    const before = workOrders.find((x) => x.id === w.id);
    setWorkOrders(workOrders.map((x) => (x.id === w.id ? { ...w, customerName: cust?.company || (w.kind === "make" ? "For stock" : "") } : x)));
    carryWorkOrderUp(before, w, { workOrders, salesOrders, setSalesOrders, setQuotes });
  };
  const deleteWO = (id) => {
    setWorkOrders(workOrders.filter((w) => w.id !== id));
    setActiveWOId(null);
  };
  // The board and the quick "shipped" button go through the same check as
  // the order screen, so an order waiting on a label or an address can't
  // be pushed to Shipped from anywhere.
  // false = stop. "labels" = go ahead, and note the customer's labels
  // are on (someone just said so).
  const shipGuard = (w) => {
    const cust = customers.find((c) => c.id === w.customerId);
    const why = shipBlock(w, cust);
    if (!why) return true;
    if (labelsAreTheOnlyBlock(w, cust)) return askLabelsOn(w, cust) ? "labels" : false;
    window.alert(`${woTitle(w) || w.number} can't be marked shipped yet.\n\n${why}`);
    return false;
  };
  const pushWOThrough = (id) => {
    const card = workOrders.find((w) => w.id === id);
    const ok = card ? shipGuard(card) : true;
    if (!ok) return;
    setWorkOrders(workOrders.map((w) => (w.id === id ? { ...w, status: "shipped", shippedAt: w.shippedAt || new Date().toISOString(), ...(ok === "labels" ? { labelsOn: true } : {}) } : w)));
  };

  /* A shipped order stays in Active for SHIPPED_STAYS_DAYS (10 days), so
     the crew can still see what just went out and reopen it if something
     comes back. After that it takes itself off. Orders put back by hand
     carry keepOnBoard and are left alone. */
  useEffect(() => {
    if (!loaded) return;
    const sweep = () => {
      const cutoff = Date.now() - SHIPPED_STAYS_DAYS * 86400000;
      const due = workOrdersRef.current.filter((w) =>
        w.status === "shipped" && !w.archived && !w.keepOnBoard && woShippedOn(w) < cutoff);
      if (!due.length) return;
      const ids = new Set(due.map((w) => w.id));
      const next = workOrdersRef.current.map((w) => (ids.has(w.id) ? { ...w, archived: true } : w));
      workOrdersRef.current = next;
      _setWorkOrders(next);
      addWOHistory(due.map((w) => makeHistoryEntry(w, {
        field: "archived", label: `Archived automatically, ${SHIPPED_STAYS_DAYS} days after it shipped`,
      }, "")));
    };
    sweep();
    const t = setInterval(sweep, 60 * 60 * 1000);
    return () => clearInterval(t);
  }, [loaded, workOrders]);

  /* Anyone on the floor can put themselves on a job for today. The name
     comes from the header picker, or from whoever is logging work. */
  const scheduleMe = (woId) => {
    const person = deviceUser || whoWorking;
    if (!person) { window.alert("Pick your name at the top of the screen first, then try again."); return; }
    setSchedule([{ id: uid(), person, date: today(), workOrderId: woId, hours: SHIFT_HOURS, note: "", at: new Date().toISOString() }, ...schedule]);
    logWOEvent(woId, `${person} put themselves on the schedule for today`);
  };

  const activeWO = workOrders.find((w) => w.id === activeWOId) || null;

  // Back out of an open work order or the invoice importer before anything else.
  useBackLayer(!!activeWO, () => setActiveWOId(null));
  useBackLayer(importOpen, () => setImportOpen(false));

  /* Which tabs have been visited, so Back returns to where you came from
     rather than a fixed home screen. Repeats collapse — bouncing between
     two tabs shouldn't build a stack you have to unwind press by press. */
  const tabStackRef = useRef([tab]);
  const TAB_IDS = ["dashboard", "week", "work", "orders", "inventory", "contacts", "schedule", "time", "reports", "prices", "equipment", "sops"];
  const goTab = (next) => {
    if (!next || next === tab || !TAB_IDS.includes(next)) return;
    const stack = tabStackRef.current;
    const seen = stack.indexOf(next);
    if (seen >= 0) stack.length = seen + 1; else stack.push(next);
    armBack();
    setTab(next);
  };

  // Innermost layer first, then the tab you came from, then out.
  const goBack = () => {
    if (backLayers.length) { backLayers[backLayers.length - 1].close(); return true; }
    const stack = tabStackRef.current;
    if (stack.length > 1) { stack.pop(); setTab(stack[stack.length - 1]); return true; }
    return false;
  };
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;

  const exitArmRef = useRef(0);
  useEffect(() => {
    armBack();
    const onPop = () => {
      backArmed = false; // the press just consumed our spare entry
      if (goBackRef.current()) { armBack(); return; }
      // Top of the app. A single press deliberately does NOT leave — that
      // is what made Back feel like it deleted the app mid-shift. Press it
      // again within a couple of seconds and we let go.
      const now = Date.now();
      if (now - exitArmRef.current < 2500) return; // second press: let it through
      exitArmRef.current = now;
      armBack();
      setExitHint(true);
      setTimeout(() => setExitHint(false), 2500);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const handleImported = ({ parsed, matchedCustomerId, fileName }) => {
    const cust = customers.find((c) => c.id === matchedCustomerId);
    const money = (n) => `$${(Number(n) || 0).toFixed(2).replace(/\.00$/, "")}`;
    // Steps come from the last work order that made the same item, the
    // way Claude copies them, since that's how the crew actually ran it.
    // The item's own defaults are the fallback.
    const stepsLike = (product) => {
      if (!product) return defaultSteps();
      const recent = workOrders
        .filter((wo) => !wo.deleted)
        .slice().sort((x, y) => String(y.createdAt || y.date || "").localeCompare(String(x.createdAt || x.date || "")))
        .flatMap((wo) => wo.lines || [])
        .find((l) => l.productId === product.id && l.steps && Object.values(l.steps).some(Boolean));
      if (recent) return { ...recent.steps };
      return product.steps ? { ...product.steps } : defaultSteps();
    };
    const lines = (parsed.lines || []).map((l) => {
      const product = matchProductForImport(l, products);
      // Quantities are held in the canonical unit and shown in whatever
      // unit the order was written in, same as typing a line by hand.
      const unit = product ? (unitsFor(product).includes(l.unit) ? l.unit : canonicalUnitFor(product)) : "sf";
      const qty = Number(l.quantity) || 0;
      return {
        id: uid(), productId: product?.id || "", desc: product ? "" : (l.description || ""),
        qtySF: product ? convertQty(product, qty, unit, "sf") : (!l.unit || l.unit === "sf" ? qty : 0),
        displayUnit: unit, done: false,
        steps: stepsLike(product),
        note: !product && l.unit && l.unit !== "sf" ? `${l.quantity} ${l.unit} on the invoice, double check against SF` : "",
        // Kept for the sales order only. The work order never carries money.
        _qty: qty, _unit: unit, _price: Number(l.unitPrice) || 0, _what: l.description || "",
      };
    });
    const unmatchedFlag = !matchedCustomerId && parsed.customerName
      ? `No matching customer found for "${parsed.customerName}", assign one above.`
      : "";
    // A quote, its sales order and its work order share one number, so the
    // next one has to be free in all three, and it stays bare (no SF/SKU
    // tail), the same as an order Claude enters.
    const number = (prefix) => `${prefix}-${nextNumber([...workOrders, ...salesOrders, ...quotes]
      .map((r) => ({ number: String(r.number || "").replace(/^(WO|SO|Q)-/, "X-") })), "X").slice(2)}`;
    const woNumber = number("WO");
    const soNumber = woNumber.replace(/^WO-/, "SO-");
    // A drop ship order is only a drop ship if it actually says where it's
    // going. A true/false with nothing behind it would just put an empty
    // address block on the packing slip.
    const shipTo = { ...EMPTY_SHIP_TO, ...(parsed.shipTo || {}) };
    const dropShip = !!parsed.dropShip && Object.values(shipTo).some((v) => String(v || "").trim());
    const company = cust?.company || parsed.customerName || "";
    const endCustomer = String(parsed.endCustomer || "").trim() || (dropShip ? (shipTo.name || shipTo.company) : "");
    // The board says whose job it is first, then who it's through when
    // that's someone else, then how much of what.
    const titleBase = importedWOTitle({ who: endCustomer || company, lines, products });
    const title = endCustomer && company && surnameOf(endCustomer) !== surnameOf(company)
      ? titleBase.replace(/^([^·]+?) · /, `$1 · ${company} · `)
      : titleBase;

    // The notes read the way Claude writes them: whose order, for whom,
    // from whom and when, what, any special asks, then payment.
    const when = (() => {
      const d = parsed.orderDate ? new Date(`${parsed.orderDate}T12:00:00`) : new Date();
      return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    })();
    const sender = String(parsed.senderName || "").trim();
    const what = lines.map((l) => {
      const product = products.find((p) => p.id === l.productId);
      return `${Math.round(l._qty * 100) / 100} ${unitLabel(l._unit)} ${product ? product.name : l._what}`.trim();
    }).join(", ");
    const pay = parsed.payment || {};
    const paid = !!pay.paid && Number(pay.amount) > 0;
    const shipLine = dropShip
      ? `Ship to ${shipToLines(shipTo).join(", ")}${shipTo.phone ? `. Phone ${shipTo.phone}` : ""}.`
      : "Ship-to address not given yet.";
    const head = [
      `${company ? `${company} order` : "Order"}${parsed.customerPO ? ` ${parsed.customerPO}` : ""}`,
      endCustomer ? ` for ${endCustomer}` : "",
      sender ? `, sent by ${sender}` : "",
      when ? ` ${when}` : "",
      ".",
    ].join("");
    const details = String(parsed.details || "").trim().replace(/\.?$/, ".");
    const woNotes = [
      [head, what ? `${what}.` : "", parsed.details ? details : ""].filter(Boolean).join(" "),
      parsed.notes || "",
      fileName ? `From invoice: ${fileName}` : "",
      unmatchedFlag,
    ].filter(Boolean).join("\n");
    const soNotes = [
      [head, what ? `${what}.` : "", parsed.details ? details : "",
        paid ? `${money(pay.amount)} paid${pay.method ? ` via ${pay.method}` : ""}${pay.reference ? `, payment ID ${pay.reference}` : ""}.` : "",
        shipLine].filter(Boolean).join(" "),
      parsed.notes || "",
      unmatchedFlag,
    ].filter(Boolean).join("\n");

    const woId = uid();
    const soId = uid();
    const cleanLine = ({ _qty, _unit, _price, _what, ...l }) => l;
    const w = {
      id: woId, number: woNumber, title,
      customerId: matchedCustomerId || "", customerName: company,
      customerPO: parsed.customerPO || "",
      dropShip, shipTo, ...(dropShip ? { blindShip: true } : {}),
      status: "not_started", date: today(), createdAt: new Date().toISOString(),
      lines: lines.map(cleanLine), readyByDate: "", shipDate: parsed.shipDate || "", shipVia: "",
      notes: woNotes, salesOrderId: soId,
    };
    // Every order gets its sales order too, so GNWS Office has the price
    // and the payment without anyone typing the order in twice.
    const so = {
      id: soId, number: soNumber, date: today(),
      ...(cust?.brand ? { brand: cust.brand } : {}),
      customerId: matchedCustomerId || "", customerPO: parsed.customerPO || "",
      lines: lines.map((l) => ({
        id: uid(), productId: l.productId, desc: l.desc, qtySF: l.qtySF, displayUnit: l.displayUnit,
        unitPrice: l._price ? String(l._price) : "",
        note: l._price ? `${Math.round(l._qty * 100) / 100} ${unitLabel(l._unit)} at ${money(l._price)}/${l._unit === "sf" ? "sq ft" : l._unit}.` : "",
      })),
      notes: soNotes, terms: "", status: "converted",
      paymentStatus: paid ? "Paid" : "Unpaid", paidVia: paid ? (pay.method || "") : "",
      quoteId: "", workOrderId: woId, shipVia: "", shipDate: parsed.shipDate || "", readyByDate: "",
      shippingCost: "", depositRequired: "",
      dropShip, shipTo, ...(dropShip ? { blindShip: true } : {}),
    };
    setSalesOrders((list) => [so, ...list]);
    setWorkOrders([w, ...workOrders]);
    setActiveWOId(w.id);
    goTab("orders");
    setOrdersSubTab("workorders");
    setImportOpen(false);
  };

  // The order screen and the order board, shared by Orders and (in the
  // beta) the Work tab's Work Orders board.
  const woDetailEl = activeWO ? (
            <WorkOrderDetail me={deviceUser}
            wo={activeWO} customers={customers} products={products} goals={goals} onGoalsChange={setGoals} sortLog={sortLog}
            onCreateProduct={(np) => setProductsLogged([...products, np], { by: whoWorking })}
            history={woHistory} onLog={(label) => logWOEvent(activeWO.id, label)}
            updates={allCustomerUpdates.filter((u) => u.wo.id === activeWO.id && u.handled?.how !== "skipped")} sender={deviceUser} onCustomerUpdate={handleCustomerUpdate}
            onScheduleMe={scheduleMe}
            onChange={updateWO} onDelete={() => deleteWO(activeWO.id)} onBack={() => setActiveWOId(null)}
            team={team} whoWorking={whoWorking} setWhoWorking={setWhoWorking} onAddTeamMember={addTeamMember}
            onUpdateCustomerSpec={(customerId, patch) => setCustomers(customers.map((c) => (c.id === customerId ? { ...c, spec: { ...c.spec, ...patch } } : c)))}
            onStopAndLog={startWork} onUpdateSort={updateSortEntry} runs={runs} workOrders={workOrders}
          />
  ) : null;
  const woBoardEl = (boardWOs, onNewWO, onImportWO) => (
            <WorkOrderBoard workOrders={boardWOs} customers={customers} products={products} goals={goals} onOpen={(id) => setActiveWOId(id)}
              onReprioritize={(ids) => setWorkOrders(workOrders.map((w) => {
                const k = ids.indexOf(w.id);
                return k < 0 || w.priority === k ? w : { ...w, priority: k };
              }))} onNew={onNewWO} onImport={onImportWO} onPushThrough={pushWOThrough}
              onMove={(id, status, orderedIds) => {
                // A move between columns shows up as a status change on
                // its own. A drag within one only reorders the cards, which
                // leaves no mark on the order worth describing, so say it.
                const card = workOrders.find((w) => w.id === id);
                const ok = card && status === "shipped" && card.status !== "shipped" ? shipGuard(card) : true;
                if (!ok) return;
                if (card && (card.status || "not_started") === status && orderedIds.indexOf(id) !== card.rank) logWOEvent(id, "Moved on the board");
                setWorkOrders(workOrders.map((w) => {
                // Every card in the destination column gets its position,
                // so the order holds on every device, not just this one.
                const rank = orderedIds.indexOf(w.id);
                const moving = w.id === id && (w.status || "not_started") !== status;
                if (rank < 0 || (w.rank === rank && !moving)) return w;
                const next = { ...w, rank };
                if (moving) Object.assign(next, { status }, status === "shipped" ? { shippedAt: w.shippedAt || new Date().toISOString() } : { shippedAt: "" }, ok === "labels" ? { labelsOn: true } : {});
                return next;
              }));
              }}
              onToggleStar={(id) => setWorkOrders(workOrders.map((w) => (w.id === id ? { ...w, starred: !w.starred } : w)))} />
  );

  const tabs = [
    { id: "dashboard", label: "Dashboard", short: "Home", icon: LayoutGrid },
    { id: "week", label: "My Week", short: "Week", icon: ListChecks },
    { id: "work", label: "Runs & Work", short: "Work", icon: Scissors },
    { id: "orders", label: "Orders", short: "Orders", icon: ClipboardList },
    { id: "inventory", label: "Inventory", short: "Stock", icon: Boxes },
    { id: "contacts", label: "Contacts", short: "People", icon: Users },
    { id: "schedule", label: "Schedule", short: "Sched", icon: CalendarDays },
    { id: "time", label: "Time", short: "Time", icon: Clock },
    { id: "equipment", label: "Vehicles", short: "Fleet", icon: Wrench },
    { id: "sops", label: "SOPs", short: "SOPs", icon: BookOpen },
    { id: "reports", label: "Reports", short: "Rates", icon: Timer },
    { id: "prices", label: "Walk-in Prices", short: "Prices", icon: Tag },
  ];

  const [ordersSubTab, setOrdersSubTab] = useState("workorders");
  const [workSubTab, setWorkSubTab] = useState(() => {
    try { return localStorage.getItem("gnws-beta-flow") === "1" ? "make" : "runs"; } catch { return "runs"; }
  });
  // Beta of the split between fulfillment (sold orders going out) and
  // work orders (making stock items). Per device, off unless turned on in
  // Settings, so the crew's screens stay as they are while it's tried.
  const [betaFlow, _setBetaFlow] = useState(() => {
    try { return localStorage.getItem("gnws-beta-flow") === "1"; } catch { return false; }
  });
  const setBetaFlow = (on) => {
    _setBetaFlow(on);
    try { localStorage.setItem("gnws-beta-flow", on ? "1" : "0"); } catch { /* private window */ }
    if (on) setWorkSubTab("make");
    else if (workSubTab === "make") setWorkSubTab("runs");
  };
  // A work order that makes stock rather than filling a sale.
  const isMakeWO = (w) => w?.kind === "make";
  const [contactsSubTab, setContactsSubTab] = useState("customers");
  const [navMenuOpen, setNavMenuOpen] = useState(false);

  // Tab order is a personal display preference (which order YOU like to
  // see them in), not shared business data — so it lives in this browser's
  // localStorage rather than the shared Supabase store. Each device/person
  // can arrange it differently.
  const [tabOrderIds, setTabOrderIds] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("gnws-tab-order") || "null");
      return Array.isArray(saved) ? saved : tabs.map((t) => t.id);
    } catch (e) { return tabs.map((t) => t.id); }
  });
  useEffect(() => {
    try { localStorage.setItem("gnws-tab-order", JSON.stringify(tabOrderIds)); } catch (e) { /* no-op */ }
  }, [tabOrderIds]);

  const knownIds = new Set(tabOrderIds);
  const fullOrder = [...tabOrderIds, ...tabs.filter((t) => !knownIds.has(t.id)).map((t) => t.id)];
  const orderedTabs = fullOrder.map((id) => tabs.find((t) => t.id === id)).filter(Boolean);

  const [draggedTabId, setDraggedTabId] = useState(null);
  const reorderTabs = (targetId) => {
    if (!draggedTabId || draggedTabId === targetId) return;
    setTabOrderIds((prev) => {
      const order = prev.includes(draggedTabId) ? prev.slice() : [...prev, draggedTabId];
      const without = order.filter((id) => id !== draggedTabId);
      const targetIndex = without.indexOf(targetId);
      without.splice(targetIndex === -1 ? without.length : targetIndex, 0, draggedTabId);
      return without;
    });
  };
  const resetTabOrder = () => setTabOrderIds(tabs.map((t) => t.id));

  const [settingsOpen, setSettingsOpen] = useState(false);

  if (!loaded) {
    return (
      <LogoLoader label="Loading shared data…">
        {loadError && (
          <div className="px-6 text-center text-xs" style={{ color: "#f0a58a", maxWidth: 360, fontFamily: MONO }}>
            Can't reach the database right now ({loadError}). Nothing is lost. Trying again every 15 seconds.
          </div>
        )}
      </LogoLoader>
    );
  }

  // Pick your name before anything else (Ero, Nov 16), so history, the
  // schedule and My Week all know who's here. Remembered on this device;
  // asks again if the name was taken off the crew list. Not a password,
  // anyone can still pick any name, and the header picker switches later.
  if (team.length && !team.includes(deviceUser)) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center px-6" style={{ background: C.ink, color: "#fff" }}>
        <div style={{ fontWeight: 900, letterSpacing: "0.08em", fontSize: 16, marginBottom: 18 }}>GNWS OPS</div>
        <div style={{ fontSize: 22, fontWeight: 800, marginBottom: 6 }}>Who are you?</div>
        <div style={{ fontSize: 13, color: "rgba(255,255,255,0.6)", marginBottom: 20, textAlign: "center" }}>
          Pick your name. This device will remember it.
        </div>
        <div className="grid grid-cols-2 gap-3 w-full" style={{ maxWidth: 360 }}>
          {team.map((n) => (
            <button
              key={n} type="button" onClick={() => setDeviceUser(n)}
              className="rounded-sm py-4"
              style={{ background: C.paper, color: C.ink, fontWeight: 800, fontSize: 17, border: `2px solid ${C.gold}` }}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen" style={{ background: C.paper, color: C.ink, fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif" }}>
      <ShipCascade />
      <NewVersionBar />
      <header style={{ background: C.ink, color: "#fff" }}>
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-2">
          {/* Our beaver under the name (Leo, Dec 17), in his holiday hat for now. The plain one is /logos/beaver.png. */}
          <div className="flex flex-col items-start gap-1.5 shrink-0">
            <span style={{ fontWeight: 900, letterSpacing: "0.08em", fontSize: 16 }}>GNWS OPS</span>
            <img src="/logos/beaver-holiday.png" alt="Good News Wood Salvation beaver" style={{ height: 72, width: "auto" }} />
          </div>
          {/* Wraps and shrinks rather than running off the side: on a
              phone these controls are wider than the screen, and the
              overflow turned into a screen of white you could scroll into. */}
          <div className="flex flex-wrap items-center justify-end gap-2 relative min-w-0">
            <CustomerUpdatesBadge count={customerUpdates.length} onClick={() => goTab("dashboard")} />
            <DeviceUserPicker team={team} value={deviceUser} onChange={setDeviceUser} />
            <SyncBar
              state={syncState} remoteAhead={remoteAhead} lastSyncedAt={lastSyncedAt}
              onSave={flushSaves} onSync={() => syncNow()}
            saveError={saveError}
            />
            {appUser?.is_admin && (
              <button
                onClick={openTeamAccess} title="Team Access"
                className="flex items-center gap-1 px-2 py-1 rounded-sm hover:opacity-80"
                style={{ fontFamily: MONO, fontSize: 11, color: "#fff", border: "1px solid #4a423a" }}
              >
                <Shield size={12} /> <span className="hidden sm:inline">Team Access</span>
              </button>
            )}
            <button
              onClick={signOut} title="Sign out"
              className="flex items-center gap-1 px-2 py-1 rounded-sm hover:opacity-80"
              style={{ fontFamily: MONO, fontSize: 11, color: "#fff", border: "1px solid #4a423a" }}
            >
              <LogOut size={12} /> <span className="hidden sm:inline">Sign out</span>
            </button>
            <button onClick={() => setSettingsOpen(true)} title="Settings" className="p-1.5 rounded-sm hover:opacity-70" style={{ border: "1px solid #4a423a" }}>
              <Settings size={15} />
            </button>
            <button onClick={() => setNavMenuOpen(!navMenuOpen)} title="Menu" className="p-1.5 rounded-sm hover:opacity-70" style={{ border: "1px solid #4a423a" }}>
              <Menu size={15} />
            </button>
            {navMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setNavMenuOpen(false)} />
                <div
                  className="absolute right-0 top-full mt-2 rounded-sm p-3 z-50"
                  style={{ background: C.ink, border: "1px solid #4a423a", minWidth: 220 }}
                >
                <div className="text-xs mb-1.5" style={{ color: C.kraftDark, fontFamily: MONO, letterSpacing: "0.08em" }}>UNDO / REDO</div>
                <div className="flex items-center gap-1 mb-3">
                  <button
                    onClick={undo} disabled={historyCounts.undo === 0} title={`Undo (${historyCounts.undo} available)`}
                    className="p-1.5 rounded-sm disabled:opacity-30 hover:opacity-70"
                    style={{ border: "1px solid #4a423a" }}
                  >
                    <RefreshCw size={13} style={{ transform: "scaleX(-1)" }} />
                  </button>
                  <button
                    onClick={redo} disabled={historyCounts.redo === 0} title={`Redo (${historyCounts.redo} available)`}
                    className="p-1.5 rounded-sm disabled:opacity-30 hover:opacity-70"
                    style={{ border: "1px solid #4a423a" }}
                  >
                    <RefreshCw size={13} />
                  </button>
                  <span className="text-xs" style={{ color: C.kraftDark, fontFamily: MONO }}>{historyCounts.undo} / {historyCounts.redo}</span>
                </div>
                <div className="text-xs mb-1.5" style={{ color: C.kraftDark, fontFamily: MONO, letterSpacing: "0.08em" }}>WHO'S WORKING</div>
                <WhoSelect team={team} current={whoWorking} onChange={setWhoWorking} onAddMember={addTeamMember} onDark />
                <div className="mt-3 pt-3" style={{ borderTop: "1px solid #4a423a" }}>
                  <a
                    href={OFFICE_URL} target="_blank" rel="noopener noreferrer"
                    className="flex items-center gap-1.5 text-sm font-bold hover:opacity-70"
                    style={{ fontFamily: MONO, color: "#fff" }}
                  >
                    <ExternalLink size={13} /> GNWS Office
                  </a>
                </div>
                <div className="mt-3 pt-3 space-y-2" style={{ borderTop: "1px solid #4a423a" }}>
                  {appUser?.is_admin && (
                    <button
                      onClick={() => { setNavMenuOpen(false); openTeamAccess(); }}
                      className="flex items-center gap-1.5 text-sm font-bold hover:opacity-70 w-full"
                      style={{ fontFamily: MONO, color: "#fff" }}
                    >
                      <Shield size={13} /> Team Access
                    </button>
                  )}
                  <button
                    onClick={() => { setNavMenuOpen(false); signOut(); }}
                    className="flex items-center gap-1.5 text-sm font-bold hover:opacity-70 w-full"
                    style={{ fontFamily: MONO, color: "#fff" }}
                  >
                    <LogOut size={13} /> Sign out
                  </button>
                </div>
                </div>
              </>
            )}
          </div>
        </div>
        {!((tab === "orders" && ordersSubTab === "workorders" && activeWO) || (tab === "work" && workSubTab === "make" && activeWO && isMakeWO(activeWO))) && (
          <nav className="max-w-6xl mx-auto px-4 gap-1 overflow-x-auto hidden sm:flex">
            {orderedTabs.map((t) => (
              <button
                key={t.id}
                draggable
                onDragStart={() => setDraggedTabId(t.id)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); reorderTabs(t.id); setDraggedTabId(null); }}
                onDragEnd={() => setDraggedTabId(null)}
                onClick={() => { goTab(t.id); if (t.id === "orders" && ordersSubTab === "workorders") setActiveWOId(null); }}
                className="flex items-center gap-1.5 px-4 py-2.5 text-sm font-bold whitespace-nowrap cursor-grab active:cursor-grabbing"
                style={{
                  fontFamily: MONO, letterSpacing: "0.05em",
                  background: tab === t.id ? C.paper : "transparent",
                  color: tab === t.id ? C.ink : C.kraftDark,
                  borderRadius: "4px 4px 0 0",
                  opacity: draggedTabId === t.id ? 0.4 : 1,
                }}
              >
                <t.icon size={15} /> {t.label}
              </button>
            ))}
          </nav>
        )}
      </header>

      {/* Phone navigation: a thumb-reachable bottom bar. The top tab strip
          is hidden under `sm`, where it would need horizontal scrolling to
          reach half the app. Tab order still comes from the same
          user-reorderable list. */}
      {!((tab === "orders" && ordersSubTab === "workorders" && activeWO) || (tab === "work" && workSubTab === "make" && activeWO && isMakeWO(activeWO))) && (
        <nav
          className="sm:hidden fixed bottom-0 left-0 right-0 z-40 flex"
          style={{
            background: C.ink,
            borderTop: `1px solid #4a423a`,
            paddingBottom: "env(safe-area-inset-bottom)",
            // Tabs get added over time. The bar shares out whatever width
            // the screen has rather than growing past it, and if they ever
            // stop fitting it scrolls, so a tab can't become unreachable.
            maxWidth: "100%",
            overflowX: "auto",
            overflowY: "hidden",
            scrollbarWidth: "none",
          }}
        >
          {orderedTabs.map((t) => (
            <button
              key={t.id}
              onClick={() => { goTab(t.id); if (t.id === "orders" && ordersSubTab === "workorders") setActiveWOId(null); }}
              className="flex flex-col items-center justify-center gap-0.5"
              style={{
                flex: "1 1 0", minWidth: 0, padding: "9px 2px 8px",
                fontFamily: MONO, fontSize: 9, letterSpacing: 0,
                background: tab === t.id ? "#2a241d" : "transparent",
                color: tab === t.id ? "#fff" : C.kraftDark,
                borderTop: `2px solid ${tab === t.id ? C.redwood : "transparent"}`,
              }}
            >
              <t.icon size={19} />
              {t.short || t.label}
            </button>
          ))}
        </nav>
      )}

      <main className="max-w-6xl mx-auto px-4 py-5 pb-24 sm:pb-5">
        {tab === "dashboard" && (
          <Dashboard workOrders={workOrders} products={products} sortLog={sortLog} units={units}
            customerUpdates={customerUpdates} customers={customers} sender={deviceUser} onCustomerUpdate={handleCustomerUpdate} onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }} goTab={goTab} whoWorking={whoWorking} />
        )}

        {tab === "orders" && !(ordersSubTab === "workorders" && activeWO) && (
          <div className="flex items-center gap-2 mb-4">
            {[["workorders", betaFlow ? "Fulfillment" : "Work Orders"], ["purchaseorders", "Purchase Orders"]].map(([id, label]) => (
              <button
                key={id} onClick={() => setOrdersSubTab(id)}
                className="px-3 py-1.5 rounded-sm text-xs"
                style={{ fontFamily: MONO, background: ordersSubTab === id ? C.ink : "transparent", color: ordersSubTab === id ? "#fff" : C.faint, border: `1px solid ${ordersSubTab === id ? C.ink : C.kraftDark}` }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {tab === "orders" && ordersSubTab === "workorders" && (
          activeWO ? woDetailEl : woBoardEl(betaFlow ? workOrders.filter((w) => !isMakeWO(w)) : workOrders, newWorkOrder, () => setImportOpen(true))
        )}
        {tab === "orders" && ordersSubTab === "purchaseorders" && (
          <ReceivingTab
            suppliers={suppliers}
            purchaseOrders={purchaseOrders} onPOChange={setPurchaseOrders}
            units={units} onUnitsChange={setUnits}
            products={products} onProductsChange={(v, o) => setProductsLogged(v, { reason: o?.reason || "work", by: whoWorking, note: o?.note || "" })}
            runGrouped={runGrouped} invLog={invLog}
          />
        )}
        {exitHint && (
          <div
            className="fixed left-1/2 z-50 px-3 py-2 rounded-sm no-print"
            style={{ bottom: 90, transform: "translateX(-50%)", background: C.ink, color: "#fff", fontFamily: MONO, fontSize: 12, whiteSpace: "nowrap" }}
          >
            Press back again to leave
          </div>
        )}
        {importOpen && (
          <ImportInvoiceModal customers={customers} products={products} onClose={() => setImportOpen(false)} onImported={handleImported} />
        )}
        {settingsOpen && (
          <SettingsModal
            team={team} onAddTeamMember={addTeamMember} onRemoveTeamMember={removeTeamMember}
            goals={goals} onGoalsChange={setGoals}
            onResetTabOrder={resetTabOrder}
            betaFlow={betaFlow} onBetaFlow={setBetaFlow}
            onClose={() => setSettingsOpen(false)}
          />
        )}

        {tab === "work" && !(workSubTab === "make" && activeWO && isMakeWO(activeWO)) && (
          <div className="flex gap-2 mb-4">
            {[...(betaFlow ? [["make", "Work Orders"]] : []), ["runs", "Runs"], ["log", "Work log"]].map(([id, label]) => (
              <button key={id} onClick={() => setWorkSubTab(id)} className="px-3 py-1.5 rounded-sm text-xs"
                style={{ fontFamily: MONO, background: workSubTab === id ? C.ink : "transparent", color: workSubTab === id ? "#fff" : C.faint, border: `1px solid ${workSubTab === id ? C.ink : C.kraftDark}` }}>
                {label}
              </button>
            ))}
          </div>
        )}
        {tab === "work" && workSubTab === "make" && betaFlow && (
          activeWO && isMakeWO(activeWO) ? woDetailEl : (
            <>
              <div className="text-xs mb-3" style={{ color: C.faint }}>
                Beta. Work orders here make stock items. Sold orders going out are on Orders, Fulfillment.
              </div>
              {woBoardEl(workOrders.filter(isMakeWO), newMakeWorkOrder, null)}
            </>
          )
        )}
        {tab === "work" && workSubTab === "log" && (
          <WorkLogView
            sortLog={sortLog} products={products} workOrders={workOrders}
            team={team} formerCrew={goals?.formerCrew || []} onAddTeamMember={addTeamMember}
            onProductsChange={(v) => setProductsLogged(v, { reason: "work", by: whoWorking })}
            onUpdateSort={updateSortEntry} onDeleteSort={deleteSortEntry}
            onAddEntry={(entry) => {
              setSortLog([entry, ...sortLog]);
              if (entry.workOrderId) logWOEvent(entry.workOrderId, `Added ${fmtDuration(entry.seconds)} of ${stepLabel(entry.step)} by hand (${entry.by})`);
            }}
            onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }}
          />
        )}
        {tab === "work" && workSubTab === "runs" && (
          <RunsTab
            runs={runs} onRunsChange={setRuns}
            workOrders={workOrders} onWorkOrdersChange={setWorkOrders}
            products={products} sortLog={sortLog} goals={goals}
            team={team} onAddTeamMember={addTeamMember} me={deviceUser}
            onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }}
            onStopAndLog={startWork} onWOEvent={logWOEvent}
          />
        )}

        {loaded && reorderScanId && (
          <ReorderScanModal
            product={products.find((x) => x.id === reorderScanId) || null}
            reorders={reorders} team={team} me={deviceUser || whoWorking}
            onPickMe={(name) => { if (!deviceUser) setDeviceUser(name); }}
            onRequest={({ product, by, note }) => {
              const ask = { id: uid(), productId: product.id, sku: product.sku, name: product.name, by, note, status: "open", at: new Date().toISOString() };
              setReorders((prev) => [ask, ...prev]);
              // A heads-up in Slack right away. If it doesn't go through,
              // the ask is still saved and shows in Inventory.
              fetch("/api/reorder-alert", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  sku: product.sku, name: product.name, by, note,
                  qty: Number(product.reorderQty) > 0 ? `${product.reorderQty} ${product.unitLabel || ""}`.trim() : "",
                  vendor: product.reorderVendor || "", shelf: product.shelfSpot || "",
                }),
              }).catch(() => {});
            }}
            onClose={() => setReorderScanId(null)}
          />
        )}

        {logJob && (
          <LogOverlay job={logJob} queued={workQueue} onClose={closeLog} onTimeOnly={logTimeOnly} onBackToClock={backToClock}>
            {(() => {
              const formProps = {
                products, onProductsChange: (v) => setProductsLogged(v, { reason: "work", by: whoWorking }),
                sortLog,
                // A batch from a run is tagged with it, so its hours can be
                // shared out to the orders in that run.
                onLogSort: (entry) => setSortLog([logJob.runId ? { ...entry, runId: logJob.runId, runNumber: logJob.runNumber || "" } : entry, ...sortLog]),
                onUpdateSort: updateSortEntry, onDeleteSort: deleteSortEntry,
                team, whoWorking, setWhoWorking, onAddTeamMember: addTeamMember,
                workOrders, onBatchLogged: advanceQueue,
                queuedSteps: workQueue.map((j) => j.step),
                runGrouped, fromClock: !!logJob.fromClock,
              };
              if (logJob.step === "sorting") return <SortingTab key={logJob.nonce} {...formProps} units={units} onUnitsChange={setUnits} jumpToUnitId={jumpToUnitId} purchaseOrders={purchaseOrders} />;
              if (logJob.step === "ship") return <ShipLogTab key={logJob.nonce} {...formProps} />;
              // Loading moves no stock, so there's nothing to count: the
              // time above is the whole log.
              if (logJob.step === "load") return null;
              return <ProcessLogTab key={logJob.nonce} {...formProps} step={logJob.step} />;
            })()}
          </LogOverlay>
        )}

        {tab === "prices" && <WalkInPricesTab products={products} />}
        {tab === "sops" && <SopsTab rows={sops} onChange={setSops} me={deviceUser} />}
        {tab === "equipment" && (
          <EquipmentTab rows={equipment} onChange={setEquipment} team={team} me={deviceUser} onAddTeamMember={addTeamMember} />
        )}

        {tab === "inventory" && (
          <InventoryTab
            products={products}
            onChange={(v, opts) => setProductsLogged(v, { by: whoWorking, ...opts })}
            invLog={invLog}
            activeId={activeProductId} setActiveId={setActiveProductId}
            workOrders={workOrders}
            reorders={reorders} onReordersChange={setReorders} me={deviceUser || whoWorking}
          />
        )}

        {tab === "contacts" && (
          <div>
            <div className="flex items-center gap-2 mb-4">
              {[["customers", "Customers"], ["vendors", "Vendors"]].map(([id, label]) => (
                <button
                  key={id} onClick={() => setContactsSubTab(id)}
                  className="px-3 py-1.5 rounded-sm text-xs"
                  style={{ fontFamily: MONO, background: contactsSubTab === id ? C.ink : "transparent", color: contactsSubTab === id ? "#fff" : C.faint, border: `1px solid ${contactsSubTab === id ? C.ink : C.kraftDark}` }}
                >
                  {label}
                </button>
              ))}
            </div>
            {contactsSubTab === "customers" && <CustomersTab customers={customers} onChange={setCustomers} workOrders={workOrders} products={products} me={deviceUser} />}
            {contactsSubTab === "vendors" && <VendorsTab suppliers={suppliers} onChange={setSuppliers} />}
          </div>
        )}

        {tab === "week" && (
          <MyWeekTab
            tasks={tasks} onChange={setTasks} team={team} me={deviceUser}
            workOrders={workOrders} schedule={schedule} products={products}
            onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }}
          />
        )}
        {tab === "schedule" && (
          <ScheduleTab
            schedule={schedule} onChange={setSchedule} team={team} workOrders={workOrders}
            me={deviceUser || whoWorking}
            onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }}
          />
        )}
        {tab === "time" && (
          <TimeClockTab
            shifts={shifts} onChange={setShifts} team={team}
            whoWorking={whoWorking} setWhoWorking={setWhoWorking}
            onAddTeamMember={addTeamMember} runGrouped={runGrouped}
            haul={haul} onHaulChange={setHaul}
            drives={drives} onDrivesChange={setDrives}
            sortLog={sortLog} workOrders={workOrders} onUpdateSort={updateSortEntry}
            onPatchSort={(ids, patch) => setSortLog(sortLog.map((e) => (ids.includes(e.id) ? { ...e, ...patch } : e)))}
            onOpenWO={(id) => { setActiveWOId(id); goTab("orders"); setOrdersSubTab("workorders"); }}
            me={deviceUser}
          />
        )}
        {tab === "reports" && (
          <ReportsTab
            sortLog={sortLog} shifts={shifts} products={products} units={units}
            purchaseOrders={purchaseOrders} suppliers={suppliers} workOrders={workOrders} team={team}
          />
        )}
      </main>
    </div>
  );
}

// The loading screen: the GNWS beaver with a light running along the edges of
// the letters. Its styles live in index.html, so the same screen shows before
// the app's code arrives and while the data loads.
function LogoLoader({ label = "Loading…", children }) {
  return (
    <div className="gnws-loader">
      <div className="gnws-logo">
        <img src="/gnws-logo.webp" alt="Good News Wood Salvation" />
        <div className="gnws-glow"><div className="gnws-light" /></div>
      </div>
      <div className="gnws-loader-text">{label}</div>
      {children}
    </div>
  );
}
