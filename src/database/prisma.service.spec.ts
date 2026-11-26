import { INestApplication } from '@nestjs/common';
import { PrismaService, buildPrismaDatasourceUrl } from './prisma.service';

describe('PrismaService Pool Config & Graceful Shutdown (AUD-14)', () => {
  it('appends connect_timeout, pool_timeout, and connection_limit defaults without clobbering existing params', () => {
    const built = buildPrismaDatasourceUrl('postgresql://u:p@127.0.0.1:5432/massaj', {
      connectTimeoutS: 8,
      poolTimeoutS: 12,
      poolLimit: 15,
    });
    expect(built).toBe(
      'postgresql://u:p@127.0.0.1:5432/massaj?connect_timeout=8&pool_timeout=12&connection_limit=15',
    );

    const preserved = buildPrismaDatasourceUrl(
      'postgresql://u:p@127.0.0.1:5432/massaj?connection_limit=5',
      { connectTimeoutS: 10, poolTimeoutS: 10, poolLimit: 20 },
    );
    expect(preserved).toBe(
      'postgresql://u:p@127.0.0.1:5432/massaj?connection_limit=5&connect_timeout=10&pool_timeout=10',
    );

    const withStmtTimeout = buildPrismaDatasourceUrl('postgresql://u:p@127.0.0.1:5432/massaj', {
      connectTimeoutS: 10,
      poolTimeoutS: 10,
      poolLimit: 10,
      statementTimeoutMs: 15000,
    });
    expect(withStmtTimeout).toContain('options=-c+statement_timeout%3D15000');
  });

  it('triggers app.close() once on SIGTERM and disconnects Prisma on module destroy', async () => {
    const prisma = new PrismaService();
    const closeMock = jest.fn().mockResolvedValue(undefined);
    const app = { close: closeMock } as unknown as INestApplication;
    const onceSpy = jest.spyOn(process, 'once');

    let sigtermHandler: (() => void) | undefined;
    onceSpy.mockImplementation(((event: string, handler: () => void) => {
      if (event === 'SIGTERM') sigtermHandler = handler;
      return process;
    }) as typeof process.once);

    prisma.enableShutdownHooks(app);
    prisma.enableShutdownHooks(app);

    expect(onceSpy).toHaveBeenCalledTimes(2); // SIGTERM + SIGINT once
    expect(sigtermHandler).toBeDefined();
    sigtermHandler!();
    sigtermHandler!();
    expect(closeMock).toHaveBeenCalledTimes(1);

    const disconnectSpy = jest.spyOn(prisma, '$disconnect').mockResolvedValue(undefined);
    await prisma.onModuleDestroy();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    onceSpy.mockRestore();
    disconnectSpy.mockRestore();
  });
});
