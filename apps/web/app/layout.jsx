import { ClerkProvider } from "@clerk/nextjs";
import "./style.css";

export const metadata = { title: "CreatorsOS | Projects" };

export default function Layout({ children }) {
  return (
    <html lang="en">
      <body>
        <ClerkProvider>{children}</ClerkProvider>
      </body>
    </html>
  );
}
