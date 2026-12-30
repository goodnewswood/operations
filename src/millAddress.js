/* The mill. Work orders, bills of lading, packing slips, the packing note
   for customers who make their own labels, and Shippo labels all ship
   from here. One place so a street-number fix lands everywhere. */
export const MILL = {
  street: "15778 Celestial Valley Rd",
  city: "North San Juan",
  state: "CA",
  zip: "95960",
};

export const millCityLine = `${MILL.city}, ${MILL.state} ${MILL.zip}`;
export const millOneLine = `${MILL.street}, ${millCityLine}`;
