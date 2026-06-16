import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";

const MockUSDCModule = buildModule("MockUSDCModule", (m) => {
  const token = m.contract("MockUSDC");

  return { token };
});

export default MockUSDCModule;
