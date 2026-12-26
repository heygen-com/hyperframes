import { auth } from "@clerk/nextjs/server";
import { OrganizationList, OrganizationSwitcher, SignIn, UserButton } from "@clerk/nextjs";
import Projects from "./projects";

export default async function Home() {
  const { userId, orgId, orgRole } = await auth();
  return (
    <main>
      <header>
        <strong>CreatorsOS</strong>
        {orgId && (
          <OrganizationSwitcher
            hidePersonal
            afterSelectOrganizationUrl="/"
            afterCreateOrganizationUrl="/"
          />
        )}
        {userId && <UserButton />}
      </header>
      {!userId ? (
        <SignIn routing="hash" />
      ) : !orgId ? (
        <OrganizationList
          hidePersonal
          afterSelectOrganizationUrl="/"
          afterCreateOrganizationUrl="/"
        />
      ) : (
        <Projects
          key={orgId}
          org={orgId}
          canCreate={["org:admin", "org:member"].includes(orgRole)}
        />
      )}
    </main>
  );
}
