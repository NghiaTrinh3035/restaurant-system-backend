import { calculateHaversineDistance, enrichBranchWithStatus } from './branch-calculator.helper';

describe('BranchCalculatorHelper (GPS Haversine & Operating Hours)', () => {
  it('calculates symmetric Haversine distance accurately between two coordinates', () => {
    // HCMUTE -> Bến Thành (~11-12 km)
    const d1 = calculateHaversineDistance(10.8507, 106.7719, 10.7721, 106.6983);
    const d2 = calculateHaversineDistance(10.7721, 106.6983, 10.8507, 106.7719);
    expect(d1).toBe(d2);
    expect(d1).toBeGreaterThan(10);
    expect(d1).toBeLessThan(15);
    expect(calculateHaversineDistance(10.85, 106.77, 10.85, 106.77)).toBe(0);
  });

  it('enriches branch with open status, todayHours and GPS distanceKm', () => {
    const days = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
      dayOfWeek,
      openTime: '00:00',
      closeTime: '23:59',
      isOpen: true,
    }));

    const enrichedOpen = enrichBranchWithStatus(
      {
        id: 'b-1',
        latitude: 10.8507,
        longitude: 106.7719,
        operatingHours: days,
      },
      10.8507,
      106.7719,
    );
    expect(enrichedOpen.isOpenNow).toBe(true);
    expect(enrichedOpen.todayHours).toBe('00:00 - 23:59');
    expect(enrichedOpen.distanceKm).toBe(0);

    const closedDays = days.map((d) => ({ ...d, isOpen: false }));
    const enrichedClosed = enrichBranchWithStatus({
      id: 'b-2',
      operatingHours: closedDays,
    });
    expect(enrichedClosed.isOpenNow).toBe(false);
    expect(enrichedClosed.todayHours).toBe('Đóng cửa hôm nay');
    expect(enrichedClosed.distanceKm).toBeNull();
  });
});
